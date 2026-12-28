import { invoke } from "../lib/backend";
import {
  AlertTriangle,
  ArrowUp,
  Check,
  ChevronDown,
  Copy,
  CornerDownRight,
  Cpu,
  FileText,
  Flame,
  Folder,
  Gauge,
  GitBranch,
  GripVertical,
  ImagePlus,
  Layers,
  ListPlus,
  Maximize2,
  MessageSquare,
  MoreHorizontal,
  Pencil,
  RefreshCw,
  Shield,
  ShieldAlert,
  ShieldCheck,
  Slash,
  Sparkles,
  Square,
  Trash2,
  X,
} from "lucide-solid";
import {
  For,
  Show,
  batch,
  createEffect,
  createMemo,
  createRoot,
  createSignal,
  createUniqueId,
  on,
  onCleanup,
  onMount,
  untrack,
  type JSX,
} from "solid-js";
import { Portal } from "solid-js/web";
import { commonText, chatComposer as copy } from "../locales/zh-CN";
import "./ChatComposer.css";
import { chatComposerText as zh } from "../locales/zh-CN";
import { copyText } from "../lib/clipboard";
import { draftAppendSuffix, hasComposerDraftContent, moveDraftTag, orderedDraftText, queuedComposerDraft, sliceDraftParts, snapshotComposerDraft, updateQueuedDraft, type ComposerDraft, type DraftPart, type DraftSelection, type FailedComposerDraft, type OrderedDraft } from "../lib/composerDraft";
import { moveComposerHistory, type ComposerHistoryCursor } from "../lib/composerHistory";
import { autocompleteConfirmation, composerEnterSends, isCompositionKey } from "../lib/composerKeyboard";
import { matchesShortcutCombo } from "../lib/hotkeys";
import { restoreOverlayFocus, trapOverlayTab } from "../lib/overlayFocus";
import { crossProjectCitation, formatFileCitation } from "../lib/droppedFiles";
import { extractCitationDisplayPath, parseFileLocation } from "../lib/paths";
import { FileTypeIcon } from "./FileTypeIcon";
import type { LightboxItem } from "./LightboxModal";
import { createFileCandidateLookup, fileMentionAtCaret, fileMentionFolder, shortlistMentions, type FileCandidateScope, type FileCandidateService } from "../lib/fileCandidates";
import {
  bindHoverPreviewDismiss,
  createHoverPreviewController,
  isHoverAnchorAlive,
} from "../lib/hoverPreview";
import { normalizeWorkspacePathKey } from "../lib/workspaces";
import { draftContainsSuggestion } from "../lib/replySuggestions";
import {
  lookupSlashCommandDescription,
  parseLeadingSlashCommand,
} from "../lib/slashCommand";
import {
  normalizeApprovalPolicy,
  type ApprovalPolicy,
  type ConversationApprovalOverride,
} from "../lib/conversationApproval";

export type ComposerModel = {
  id: string;
  label: string;
  supportsEffort?: boolean;
  defaultEffort?: ReasoningEffort;
};

export type ReasoningEffort = "low" | "medium" | "high" | "xhigh";

export type ModelFamily = "Gemini" | "Claude / GPT" | typeof zh.otherFamily;

export type BaseModelGroup = {
  key: string;
  baseLabel: string;
  family: ModelFamily;
  variants: Partial<Record<ReasoningEffort, ComposerModel>>;
  supportedEfforts: ReasoningEffort[];
  defaultModel: ComposerModel;
};

export type ComposerImageAttachment = {
  id: string;
  index: number;
  name: string;
  mimeType: string;
  base64: string;
  previewUrl: string;
};

export type ComposerQuoteAttachment = {
  id: string;
  index: number;
  text: string;
};

export type PastedTextCapsule = {
  id: string;
  index: number;
  label?: string;
  text: string;
  charCount: number;
  lineCount: number;
  code?: boolean;
};

export type MentionConversationItem = {
  cascadeId: string;
  title: string;
  projectName?: string;
};

export type SlashCommandItem = {
  name: string;
  description: string;
  source?: string;
};

export type QueuedMessage = {
  id: string;
  text: string;
  images?: ComposerImageAttachment[];
  draft?: ComposerDraft;
  createdAt?: number;
  dispatchFailed?: boolean;
};

export type ComposerGitStatus = {
  branch: string;
  added: number;
  removed: number;
  dirtyCount?: number;
};

export type ComposerQuotaBreakdownItem = {
  label: string;
  remainingPct: number;
  resetLabel?: string | null;
};

export type ComposerQuotaSummary = {
  fiveHourRemainingPct?: number | null;
  fiveHourResetLabel?: string | null;
  weeklyRemainingPct?: number | null;
  weeklyResetLabel?: string | null;
  modelBreakdown?: readonly ComposerQuotaBreakdownItem[];
};

export type ComposerTokenGroup = {
  label: string;
  tokens: number;
};

export type ComposerContextStatus = {
  usedTokens: number;
  limitTokens: number;
  tokenGroups?: readonly ComposerTokenGroup[];
};

export type ComposerCacheStatus = {
  expiresAtMs?: number | null;
  windowMs?: number | null;
  hitRate?: number | null;
  cachedTokens?: number | null;
  totalInputTokens?: number | null;
  model?: string | null;
  keepaliveEnabled?: boolean;
};

export type ComposerLsMemoryStatus = {
  rssBytes: number;
  pid?: number | null;
  version?: string | null;
  processName?: string | null;
};

export type ComposerStallHint = {
  elapsedSeconds?: number;
  message?: string;
  diagnosticsText?: string;
};

export type ComposerSendPayload = {
  ordered?: OrderedDraft;
  text: string;
  rawText: string;
  images: ComposerImageAttachment[];
  quotes: ComposerQuoteAttachment[];
  pastedBlocks: PastedTextCapsule[];
  effort: ReasoningEffort;
};

type QueueEditHandle = {
  scope?: () => string | undefined;
  save: (payload: ComposerSendPayload) => void;
  close: () => void;
};

type QueueEdit = {
  id: string;
  scope?: string;
  draft: ComposerDraft;
  handle?: QueueEditHandle;
};

const COMPOSER_CLIPBOARD_TYPE = "application/x-antigravity-composer";
const COMPOSER_TAG_DRAG = "application/x-antigravity-composer-tag";
let composerClipboard: { id: string; text: string; draft: ComposerDraft; scope?: FileCandidateScope } | undefined;

export type ChatComposerProps = {
  ordered?: OrderedDraft;
  onOrderedChange?: (ordered: OrderedDraft | undefined) => void;
  onCancelEdit?: () => void;
  value: string;
  onInput: (val: string) => void;
  onSend: () => void;
  onStop: () => void;
  disabled: boolean;
  canSend: boolean;
  submissionBlocked?: boolean;
  pending: boolean;
  /** Pending because the agent waits on a tool approval, not because it is generating. */
  awaitingApproval?: boolean;
  stopping: boolean;
  models: readonly ComposerModel[];
  selectedModel: string;
  onSelectModel: (id: string) => void;
  placeholder: string;
  inputAriaLabel: string;
  modelAriaLabel: string;
  loadingModelsLabel: string;
  sendLabel: string;
  showSubmitLabel?: boolean;
  stopLabel: string;
  stoppingLabel: string;
  connectionModeLabel: string;
  hostLabel?: string;
  enterHintLabel: string;
  resumedBadge?: string;
  inputRef?: (el: HTMLElement) => void;

  // Docked reply suggestions (rendered directly above the composer card)
  replySuggestions?: readonly string[];
  onSelectReplySuggestion?: (text: string, mode: "send" | "fill") => void;

  // Phase 2 optional multimodal, autocomplete, PowerSlider, queue & status pills
  images?: readonly ComposerImageAttachment[];
  onImagesChange?: (images: ComposerImageAttachment[]) => void;
  onOpenLightbox?: (item: LightboxItem) => void;
  quotes?: readonly ComposerQuoteAttachment[];
  onQuotesChange?: (quotes: ComposerQuoteAttachment[]) => void;
  pastedBlocks?: readonly PastedTextCapsule[];
  onPastedBlocksChange?: (blocks: PastedTextCapsule[]) => void;
  longPasteThreshold?: number;
  sendShortcut?: "enter" | "ctrl_enter";
  nativeDropPoint?: { x: number; y: number };
  nativeDropRef?: (handle: {
    append: (scope: string, parts: readonly DraftPart[], quotes?: readonly ComposerQuoteAttachment[], pastes?: readonly PastedTextCapsule[]) => "applied" | "busy" | "unavailable";
    locate: (point: { x: number; y: number }) => DraftSelection | undefined;
    insert: (selection: DraftSelection | undefined, parts: DraftPart[], images: ComposerImageAttachment[], pastes: PastedTextCapsule[]) => void;
  } | undefined) => void;
  onSendPayload?: (payload: ComposerSendPayload) => void;
  failedDrafts?: readonly FailedComposerDraft[];
  onRestoreFailedDraft?: (id: string) => void;
  onDismissFailedDraft?: (id: string) => void;

  fileCandidates?: FileCandidateService;
  mentionScope?: FileCandidateScope;
  mentionConversationKey?: string;
  /** Opens a structured file citation chip; unavailable without a host/project scope. */
  onOpenFileCitation?: (citation: string, isCurrent: () => boolean) => void;
  sentPrompts?: readonly (string | ComposerDraft)[];
  mentionConversations?: readonly MentionConversationItem[];
  slashCommands?: readonly SlashCommandItem[];
  onSelectSlashCommand?: (command: SlashCommandItem) => void;
  onSelectMentionFile?: (filePath: string) => void;
  onSelectMentionConversation?: (item: MentionConversationItem) => void;
  onOpenBtw?: () => void;
  btwActiveCount?: number;

  selectedEffort?: ReasoningEffort | string;
  onSelectEffort?: (effort: ReasoningEffort) => void;
  showEffortPicker?: boolean;

  approvalPolicyOverride?: ConversationApprovalOverride;
  effectiveApprovalPolicy?: ApprovalPolicy;
  globalApprovalPolicy?: ApprovalPolicy | string;
  onSelectApprovalPolicy?: (override: ConversationApprovalOverride) => void;

  queuedMessages?: readonly QueuedMessage[];
  onEnqueueMessage?: (item: QueuedMessage) => void;
  onReorderQueue?: (next: QueuedMessage[]) => void;
  onBeginQueueEdit?: (id: string) => QueueEditHandle | undefined;
  onRemoveQueuedMessage?: (id: string) => void;
  onSendQueuedNow?: (id: string) => void;
  canSendQueuedNow?: boolean;
  onClearQueue?: () => void;

  gitStatus?: ComposerGitStatus | null;
  onOpenGitDiff?: () => void;
  quotaStatus?: ComposerQuotaSummary | null;
  onOpenQuota?: () => void;
  contextStatus?: ComposerContextStatus | null;
  cacheStatus?: ComposerCacheStatus | null;
  lsMemoryStatus?: ComposerLsMemoryStatus | null;
  onOpenDiagnostics?: () => void;
  stallHint?: ComposerStallHint | string | null;
  onCopyStallDiagnostics?: (text: string) => void;
};

const DEFAULT_LONG_PASTE_THRESHOLD = 2000;
const EFFORT_BY_BASE_MODEL_KEY = "ag.composer.effortByBaseModel.v1";
const MAX_AUTOCOMPLETE_ITEMS = 12;

const EFFORT_ORDER: readonly ReasoningEffort[] = ["low", "medium", "high", "xhigh"];
const FAMILY_ORDER: readonly ModelFamily[] = ["Gemini", "Claude / GPT", zh.otherFamily];
const EFFORT_SUFFIX_RE = /\s*\((x-?high|extra[\s-]+high|max|high|medium|low)\)\s*$/i;

const EFFORT_LEVELS: readonly {
  id: ReasoningEffort;
  label: string;
  short: string;
  bars: number;
  desc: string;
}[] = [
  { id: "low", label: copy.effortLow, short: copy.effortLow, bars: 1, desc: copy.effortLowDesc },
  { id: "medium", label: copy.effortMedium, short: copy.effortMedium, bars: 2, desc: copy.effortMediumDesc },
  { id: "high", label: copy.effortHigh, short: copy.effortHigh, bars: 3, desc: copy.effortHighDesc },
  { id: "xhigh", label: copy.effortMax, short: copy.effortMax, bars: 4, desc: copy.effortMaxDesc },
];

const DEFAULT_SLASH_COMMANDS: readonly SlashCommandItem[] = [
  { name: "/goal", description: copy.slashGoal, source: "builtin" },
  { name: "/btw", description: copy.slashBtw, source: "builtin" },
  { name: "/compact", description: copy.slashCompact, source: "builtin" },
  { name: "/code-review", description: copy.slashReview, source: "builtin" },
];

type AutocompleteState =
  | { kind: "mention"; query: string; replaceStart: number; replaceEnd: number }
  | { kind: "slash"; query: string; replaceStart: number; replaceEnd: number };

type AutocompleteOption =
  | { kind: "mention"; path: string; isDir: boolean; baseName: string; dirName: string; rootLabel?: string }
  | { kind: "conversation"; item: MentionConversationItem }
  | { kind: "slash"; item: SlashCommandItem; displayName: string };

function uid(prefix: string): string {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

function normalizeEffort(raw?: string | null): ReasoningEffort {
  switch (raw) {
    case "low":
    case "medium":
    case "high":
    case "xhigh":
      return raw;
    default:
      return "medium";
  }
}

function parseModelEffortSuffix(label: string): {
  baseLabel: string;
  effort: ReasoningEffort | null;
} {
  const trimmed = label.trim();
  const match = trimmed.match(EFFORT_SUFFIX_RE);
  if (!match) {
    return { baseLabel: trimmed, effort: null };
  }
  const token = match[1].toLowerCase().replace(/[\s-]+/g, "");
  let effort: ReasoningEffort;
  if (token === "low") effort = "low";
  else if (token === "medium") effort = "medium";
  else if (token === "high") effort = "high";
  else effort = "xhigh";

  const stripped = trimmed.slice(0, match.index).trim();
  return {
    baseLabel: stripped || trimmed,
    effort,
  };
}

function classifyModelFamily(baseLabel: string, id?: string): ModelFamily {
  const hay = `${baseLabel} ${id ?? ""}`.toLowerCase();
  if (/\bgemini\b/.test(hay) || /\b(?:neon|carbon|hydrogen|helium|gemma)\b/.test(hay)) {
    return "Gemini";
  }
  if (
    /\b(?:claude|sonnet|opus|haiku|gpt|openai|o1|o3|o4|codex)\b/.test(hay) ||
    hay.includes("gpt-")
  ) {
    return "Claude / GPT";
  }
  return zh.otherFamily;
}

export function groupComposerModels(models: readonly ComposerModel[]): BaseModelGroup[] {
  const groups: BaseModelGroup[] = [];
  const byKey = new Map<string, BaseModelGroup>();

  for (const model of models) {
    const rawLabel = (model.label || model.id).trim();
    const { baseLabel, effort } = parseModelEffortSuffix(rawLabel);
    const normalizedBase = baseLabel.toLowerCase();

    let key = normalizedBase;
    const existing = byKey.get(key);
    if (existing) {
      if (effort !== null) {
        if (!existing.variants[effort]) {
          existing.variants[effort] = model;
        }
        continue;
      }
      if (Object.keys(existing.variants).length === 0 && existing.defaultModel.id !== model.id) {
        key = `${normalizedBase}::${model.id}`;
      } else {
        continue;
      }
    }

    const variants: Partial<Record<ReasoningEffort, ComposerModel>> = {};
    if (effort !== null) {
      variants[effort] = model;
    }

    const group: BaseModelGroup = {
      key,
      baseLabel,
      family: classifyModelFamily(baseLabel, model.id),
      variants,
      supportedEfforts: [],
      defaultModel: model,
    };
    byKey.set(key, group);
    groups.push(group);
  }

  for (const group of groups) {
    group.supportedEfforts = EFFORT_ORDER.filter((eff) => Boolean(group.variants[eff]));
    if (group.supportedEfforts.length > 0) {
      const firstSupported = group.supportedEfforts[0];
      group.defaultModel =
        group.variants.high ??
        group.variants.medium ??
        group.variants[firstSupported] ??
        group.defaultModel;
    }
  }

  return groups;
}

function groupDisplayLabel(group: BaseModelGroup): string {
  return group.supportedEfforts.length >= 2 ? group.baseLabel : group.defaultModel.label;
}

function findEffortInGroup(group: BaseModelGroup, modelId: string): ReasoningEffort | null {
  for (const eff of EFFORT_ORDER) {
    if (group.variants[eff]?.id === modelId) {
      return eff;
    }
  }
  return null;
}

function groupContainsModelId(group: BaseModelGroup, modelId: string): boolean {
  if (group.defaultModel.id === modelId) return true;
  return findEffortInGroup(group, modelId) !== null;
}

function resolveVariantForGroup(
  group: BaseModelGroup,
  currentEffort?: ReasoningEffort | null,
): { model: ComposerModel; effort: ReasoningEffort | null } {
  if (group.supportedEfforts.length === 0) {
    return { model: group.defaultModel, effort: null };
  }
  if (group.supportedEfforts.length === 1) {
    const only = group.supportedEfforts[0];
    return { model: group.variants[only] ?? group.defaultModel, effort: only };
  }

  const remembered = loadEffortByBaseModelMap()[group.key];
  if (remembered && group.variants[remembered]) {
    return { model: group.variants[remembered]!, effort: remembered };
  }
  if (currentEffort && group.variants[currentEffort]) {
    return { model: group.variants[currentEffort]!, effort: currentEffort };
  }
  if (group.variants.high) {
    return { model: group.variants.high, effort: "high" };
  }
  if (group.variants.medium) {
    return { model: group.variants.medium, effort: "medium" };
  }
  const first = group.supportedEfforts[0];
  return { model: group.variants[first] ?? group.defaultModel, effort: first };
}

function nearestSupportedEffort(
  group: BaseModelGroup,
  targetIdx: number,
): ReasoningEffort | null {
  let best: ReasoningEffort | null = null;
  let bestDist = Number.POSITIVE_INFINITY;
  for (const eff of group.supportedEfforts) {
    const idx = EFFORT_ORDER.indexOf(eff);
    const dist = Math.abs(idx - targetIdx);
    if (dist < bestDist) {
      bestDist = dist;
      best = eff;
    }
  }
  return best;
}

function loadEffortByBaseModelMap(): Record<string, ReasoningEffort> {
  if (typeof window === "undefined") return {};
  try {
    const raw = window.localStorage.getItem(EFFORT_BY_BASE_MODEL_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as Record<string, string>;
    const out: Record<string, ReasoningEffort> = {};
    for (const [k, v] of Object.entries(parsed)) {
      out[k] = normalizeEffort(v);
    }
    return out;
  } catch {
    return {};
  }
}

function saveEffortForBaseModel(baseKey: string, effort: ReasoningEffort): void {
  if (typeof window === "undefined" || !baseKey) return;
  try {
    const map = loadEffortByBaseModelMap();
    map[baseKey] = effort;
    window.localStorage.setItem(EFFORT_BY_BASE_MODEL_KEY, JSON.stringify(map));
  } catch {
    // Ignore storage quota or private mode failures
  }
}

function reindexImages(list: readonly ComposerImageAttachment[]): ComposerImageAttachment[] {
  return list.map((item, idx) => ({ ...item, index: idx + 1 }));
}

function reindexQuotes(list: readonly ComposerQuoteAttachment[]): ComposerQuoteAttachment[] {
  return list.map((item, idx) => ({ ...item, index: idx + 1 }));
}

function formatQuotePreview(text: string, maxChars = 42): string {
  const oneLine = text.replace(/\s+/g, " ").trim();
  if (oneLine.length <= maxChars) return oneLine;
  return `${oneLine.slice(0, maxChars).trimEnd()}...`;
}

function quoteToMarkdownBlock(text: string): string {
  const trimmed = text.trim();
  if (!trimmed) return "";
  return trimmed
    .split(/\r?\n/)
    .map((line) => (line.trim() ? `> ${line}` : ">"))
    .join("\n");
}

function reindexPastes(list: readonly PastedTextCapsule[]): PastedTextCapsule[] {
  return list.map((item, idx) => ({ ...item, index: idx + 1 }));
}

function readFileAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === "string") resolve(reader.result);
      else reject(new Error("Invalid image data"));
    };
    reader.onerror = () => reject(reader.error ?? new Error("Failed to read file"));
    reader.readAsDataURL(file);
  });
}

function clampPct(val?: number | null): number {
  if (val === null || val === undefined || !Number.isFinite(val)) return 0;
  return Math.max(0, Math.min(100, val));
}

function formatCompactTokens(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens < 0) return "0";
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1)}M`;
  if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(tokens >= 100_000 ? 0 : 1)}k`;
  return `${Math.round(tokens)}`;
}

function formatMemoryBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 MB";
  const mb = bytes / (1024 * 1024);
  if (mb >= 1024) return `${(mb / 1024).toFixed(2)} GB`;
  return `${Math.round(mb)} MB`;
}

function formatCountdown(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  const mins = Math.floor(s / 60);
  const rem = s % 60;
  return `${mins}:${rem.toString().padStart(2, "0")}`;
}

function formatHitRate(raw?: number | null): string | null {
  if (raw === null || raw === undefined || !Number.isFinite(raw)) return null;
  const pct = raw <= 1 ? raw * 100 : raw;
  return `${Math.max(0, Math.min(100, pct)).toFixed(0)}%`;
}

function toneForRemaining(pct: number): "ok" | "warn" | "danger" {
  if (pct <= 15) return "danger";
  if (pct <= 35) return "warn";
  return "ok";
}

function toneForUsage(pct: number): "ok" | "warn" | "danger" {
  if (pct >= 88) return "danger";
  if (pct >= 70) return "warn";
  return "ok";
}

function ringDashOffset(radius: number, pct: number): number {
  const c = 2 * Math.PI * radius;
  return c * (1 - clampPct(pct) / 100);
}

function normalizeSlashName(name: string): string {
  const trimmed = name.trim();
  if (!trimmed) return "/";
  return trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
}

function composeFinalText(
  raw: string,
  pastes: readonly PastedTextCapsule[],
  quotes: readonly ComposerQuoteAttachment[] = [],
  ordered?: OrderedDraft,
): string {
  const byId = new Map(quotes.map((q) => [q.id, q]));
  const pasteLabels = new Map(pastes.map((p, i) => [p.id, `[附件 #${i + 1}]`]));
  const parts = ordered && orderedDraftText(ordered) === raw ? ordered.parts : [];
  const referencedQuotes = new Set<string>();
  let out = parts.length ? parts.map((part) => {
    const quote = part.kind === "quote" ? byId.get(part.id) : undefined;
    if (quote) {
      referencedQuotes.add(quote.id);
      return `\n\n${quoteToMarkdownBlock(quote.text)}\n\n`;
    }
    return part.kind === "paste" ? pasteLabels.get(part.id) ?? part.text : part.text;
  }).join("") : raw;
  const prefix = quotes.filter((q) => !referencedQuotes.has(q.id)).map((q) => quoteToMarkdownBlock(q.text)).join("\n\n");
  if (prefix) out = out.trim() ? `${prefix}\n\n${out.trimStart()}` : prefix;
  if (pastes.length === 0) return out;
  const pasteBody = pastes
    .map((p) => {
      const heading = `${pasteLabels.get(p.id)}${p.label ? ` ${p.label}` : ""}`;
      if (!p.code) return `${heading}\n${p.text}`;
      const fence = "`".repeat([...p.text.matchAll(/`+/g)].reduce((length, run) => Math.max(length, run[0].length + 1), 3));
      return `${heading}\n${fence}\n${p.text}${p.text.endsWith("\n") ? "" : "\n"}${fence}`;
    })
    .join("\n\n");
  if (!out.trim()) return pasteBody;
  return `${out.trimEnd()}\n\n${pasteBody}`;
}

export function ChatComposer(props: ChatComposerProps): JSX.Element {
  const modelListboxId = `ag-composer-model-list-${createUniqueId()}`;
  const approvalListboxId = `ag-composer-approval-list-${createUniqueId()}`;
  let editorEl: HTMLDivElement | undefined;
  let draggingTag: string | undefined;
  const [dragPoint, setDragPoint] = createSignal<{ x: number; y: number }>();
  const [pasteNotice, setPasteNotice] = createSignal("");
  let autocompleteEl: HTMLDivElement | undefined;
  let fileInputEl: HTMLInputElement | undefined;
  let modelRootRef: HTMLDivElement | undefined;
  let modelTriggerRef: HTMLButtonElement | undefined;
  let modelPopoverRef: HTMLDivElement | undefined;
  let powerTriggerRef: HTMLButtonElement | undefined;
  let powerPopoverRef: HTMLDivElement | undefined;
  let approvalTriggerRef: HTMLButtonElement | undefined;
  let approvalPopoverRef: HTMLDivElement | undefined;
  let approvalPosFrame: number | undefined;
  let dragDepth = 0;
  let isComposing = false;
  let lastSyncedText = "";
  let lastSyncedImgSig = "";
  let lastSyncedQuoteSig = "";
  let savedRange: Range | null = null;
  let lastOrdered: OrderedDraft | undefined;
  let lastScope: string | undefined;
  let bypassPasteFold = false;
  const undo: ComposerDraft[] = [];
  const redo: ComposerDraft[] = [];
  const historyCursors = new Map<string, ComposerHistoryCursor>();

  // Local fallbacks for uncontrolled usage
  const [localImages, setLocalImages] = createSignal<ComposerImageAttachment[]>([]);
  const [localQuotes, setLocalQuotes] = createSignal<ComposerQuoteAttachment[]>([]);
  const [localPastes, setLocalPastes] = createSignal<PastedTextCapsule[]>([]);
  const [localQueue, setLocalQueue] = createSignal<QueuedMessage[]>([]);
  const [localEffort, setLocalEffort] = createSignal<ReasoningEffort>("medium");

  // UI interaction state
  const [draggingFiles, setDraggingFiles] = createSignal(false);
  const [draggingConversation, setDraggingConversation] = createSignal(false);
  const [draggingProjectFile, setDraggingProjectFile] = createSignal(false);
  type HoveredInlineImg = {
    img: ComposerImageAttachment;
    left: number;
    top: number;
    anchor: HTMLElement;
  };
  type HoveredInlineQuote = {
    quote: ComposerQuoteAttachment;
    left: number;
    top: number;
    anchor: HTMLElement;
  };
  type HoveredQueueItem = {
    id: string;
    index: number;
    text: string;
    imageCount: number;
    left: number;
    top: number;
    anchor: HTMLElement;
  };
  const [hoveredInlineImg, setHoveredInlineImg] = createSignal<HoveredInlineImg | null>(null);
  const [hoveredInlineQuote, setHoveredInlineQuote] = createSignal<HoveredInlineQuote | null>(null);
  const [hoveredQueueItem, setHoveredQueueItem] = createSignal<HoveredQueueItem | null>(null);
  const imgHover = createHoverPreviewController<HoveredInlineImg>({ onChange: setHoveredInlineImg });
  const quoteHover = createHoverPreviewController<HoveredInlineQuote>({ onChange: setHoveredInlineQuote });
  const queueHover = createHoverPreviewController<HoveredQueueItem>({ onChange: setHoveredQueueItem });

  function dismissInlineHoverPreviews() {
    imgHover.clear();
    quoteHover.clear();
  }

  function dismissAllHoverPreviews() {
    imgHover.clear();
    quoteHover.clear();
    queueHover.clear();
  }
  const [isEditorEmpty, setIsEditorEmpty] = createSignal(true);
  const [editingPasteId, setEditingPasteId] = createSignal<string | null>(null);
  const [pasteModalDraft, setPasteModalDraft] = createSignal("");
  let pasteReturn: { scope?: string; selection: DraftSelection; trigger: HTMLElement | null } | undefined;

  // Autocomplete state
  const [caretPos, setCaretPos] = createSignal(0);
  const [acDismissed, setAcDismissed] = createSignal(false);
  const [editorFocused, setEditorFocused] = createSignal(false);
  const [acIndex, setAcIndex] = createSignal(0);

  // Model dropdown popover state
  const [modelMenuOpen, setModelMenuOpen] = createSignal(false);
  const [modelActiveIndex, setModelActiveIndex] = createSignal(-1);
  const [modelMenuPos, setModelMenuPos] = createSignal<{
    left: number;
    top?: number;
    bottom?: number;
    minWidth: number;
    maxWidth: number;
    maxHeight: number;
    direction: "up" | "down";
  } | null>(null);

  // PowerSlider popover state
  const [powerOpen, setPowerOpen] = createSignal(false);
  const [powerPos, setPowerPos] = createSignal<{ left: number; bottom: number } | null>(null);

  // Per-conversation approval policy popover state
  const [approvalMenuOpen, setApprovalMenuOpen] = createSignal(false);
  const [approvalActiveIndex, setApprovalActiveIndex] = createSignal(0);
  const [approvalMenuPos, setApprovalMenuPos] = createSignal<{
    left: number;
    top?: number;
    bottom?: number;
    width: number;
    direction: "up" | "down";
  } | null>(null);

  // Queue drag & inline edit state
  const [dragQueueIndex, setDragQueueIndex] = createSignal<number | null>(null);
  const [dragOverQueueIndex, setDragOverQueueIndex] = createSignal<number | null>(null);
  const [queueEdit, setQueueEdit] = createSignal<QueueEdit>();
  let queueListEl: HTMLDivElement | undefined;

  // Cache timer & stall copy state
  const [nowMs, setNowMs] = createSignal(Date.now());
  const [stallCopied, setStallCopied] = createSignal(false);
  let stallCopyTimer: ReturnType<typeof setTimeout> | undefined;

  const activeImages = createMemo<readonly ComposerImageAttachment[]>(() =>
    props.images !== undefined ? props.images : localImages(),
  );
  const activeQuotes = createMemo<readonly ComposerQuoteAttachment[]>(() =>
    props.quotes !== undefined ? props.quotes : localQuotes(),
  );
  const activePastes = createMemo<readonly PastedTextCapsule[]>(() =>
    props.pastedBlocks !== undefined ? props.pastedBlocks : localPastes(),
  );
  const activeQueue = createMemo<readonly QueuedMessage[]>(() =>
    props.queuedMessages !== undefined ? props.queuedMessages : localQueue(),
  );

  // Reactive liveness & lifecycle guards for floating hover previews
  createEffect(() => {
    const hovered = hoveredInlineImg();
    const imgs = activeImages();
    if (!hovered && !imgHover.hasPendingTimer()) return;
    imgHover.syncLiveness((cur) =>
      imgs.some(
        (img) =>
          img.id === cur.img.id &&
          img.index === cur.img.index &&
          img.previewUrl === cur.img.previewUrl,
      ),
    );
  });

  createEffect(() => {
    const hovered = hoveredInlineQuote();
    const quotes = activeQuotes();
    if (!hovered && !quoteHover.hasPendingTimer()) return;
    quoteHover.syncLiveness((cur) =>
      quotes.some(
        (q) =>
          q.id === cur.quote.id &&
          q.index === cur.quote.index &&
          q.text === cur.quote.text,
      ),
    );
  });

  createEffect(() => {
    const hovered = hoveredQueueItem();
    const queue = activeQueue();
    const editingId = queueEdit()?.id;
    if (!hovered && !queueHover.hasPendingTimer()) return;
    queueHover.syncLiveness(
      (cur) =>
        cur.id !== editingId &&
        queue.some(
          (q, idx) =>
            q.id === cur.id &&
            idx + 1 === cur.index &&
            (q.text ?? "") === cur.text &&
            (q.images?.length ?? 0) === cur.imageCount,
        ),
    );
  });

  createEffect(() => {
    if (props.disabled) {
      dismissAllHoverPreviews();
    }
  });

  createEffect(
    on(
      () => props.mentionConversationKey,
      () => dismissAllHoverPreviews(),
      { defer: true },
    ),
  );

  createEffect(() => {
    const img = hoveredInlineImg();
    const quote = hoveredInlineQuote();
    const queue = hoveredQueueItem();
    const activeAnchor = img?.anchor ?? quote?.anchor ?? queue?.anchor ?? null;
    if (!activeAnchor || typeof window === "undefined") return;

    if (!isHoverAnchorAlive(activeAnchor)) {
      dismissAllHoverPreviews();
      return;
    }

    const unbind = bindHoverPreviewDismiss({
      windowObj: window,
      documentObj: document,
      getAnchor: () =>
        hoveredInlineImg()?.anchor ??
        hoveredInlineQuote()?.anchor ??
        hoveredQueueItem()?.anchor ??
        null,
      onDismiss: dismissAllHoverPreviews,
    });

    let observer: MutationObserver | undefined;
    if (typeof MutationObserver !== "undefined") {
      const observeRoot = img || quote ? editorEl : queueListEl;
      if (observeRoot) {
        observer = new MutationObserver(() => {
          const currentAnchor =
            hoveredInlineImg()?.anchor ??
            hoveredInlineQuote()?.anchor ??
            hoveredQueueItem()?.anchor ??
            null;
          if (!isHoverAnchorAlive(currentAnchor)) {
            dismissAllHoverPreviews();
          }
        });
        observer.observe(observeRoot, { childList: true, subtree: true });
      }
    }

    onCleanup(() => {
      observer?.disconnect();
      unbind();
    });
  });
  const modelGroups = createMemo<BaseModelGroup[]>(() => groupComposerModels(props.models));

  const modelFamilySections = createMemo<
    { family: ModelFamily; items: { group: BaseModelGroup; flatIndex: number }[] }[]
  >(() => {
    const groups = modelGroups();
    const sections: {
      family: ModelFamily;
      items: { group: BaseModelGroup; flatIndex: number }[];
    }[] = [];
    let flatIndex = 0;
    for (const family of FAMILY_ORDER) {
      const matched = groups.filter((g) => g.family === family);
      if (matched.length === 0) continue;
      sections.push({
        family,
        items: matched.map((group) => ({ group, flatIndex: flatIndex++ })),
      });
    }
    return sections;
  });

  const orderedModelGroups = createMemo<BaseModelGroup[]>(() =>
    modelFamilySections().flatMap((sec) => sec.items.map((item) => item.group)),
  );

  const currentModel = createMemo(() =>
    props.models.find((m) => m.id === props.selectedModel),
  );

  const activeModelGroup = createMemo<BaseModelGroup | undefined>(() => {
    const selectedId = props.selectedModel;
    if (!selectedId) return undefined;
    return modelGroups().find((g) => groupContainsModelId(g, selectedId));
  });

  const activeVariantEffort = createMemo<ReasoningEffort | null>(() => {
    const group = activeModelGroup();
    if (!group || !props.selectedModel) return null;
    return findEffortInGroup(group, props.selectedModel);
  });

  const activeModelFlatIndex = createMemo(() => {
    const active = activeModelGroup();
    if (!active) return -1;
    return orderedModelGroups().findIndex((g) => g.key === active.key);
  });

  const activeModelTriggerLabel = createMemo(() => {
    const group = activeModelGroup();
    if (group) return groupDisplayLabel(group);
    const raw = currentModel()?.label;
    if (raw) return raw;
    return props.models.length === 0 ? props.loadingModelsLabel : props.selectedModel || props.loadingModelsLabel;
  });

  const effectiveEffort = createMemo<ReasoningEffort>(() => {
    const variantEff = activeVariantEffort();
    if (variantEff !== null) return variantEff;
    return props.selectedEffort !== undefined ? normalizeEffort(props.selectedEffort) : localEffort();
  });

  const currentEffortMeta = createMemo(
    () => EFFORT_LEVELS.find((e) => e.id === effectiveEffort()) ?? EFFORT_LEVELS[1],
  );

  const showApprovalControl = createMemo(
    () => Boolean(props.onSelectApprovalPolicy) && !props.onCancelEdit,
  );

  const normalizedGlobalApprovalPolicy = createMemo<ApprovalPolicy>(() =>
    normalizeApprovalPolicy(props.globalApprovalPolicy, "ask"),
  );

  const effectiveApprovalPolicy = createMemo<ApprovalPolicy>(() => {
    if (props.effectiveApprovalPolicy) return props.effectiveApprovalPolicy;
    return props.approvalPolicyOverride ?? normalizedGlobalApprovalPolicy();
  });

  const isApprovalOverridden = createMemo(() => props.approvalPolicyOverride != null);

  function approvalPolicyShortLabel(policy: ApprovalPolicy): string {
    switch (policy) {
      case "auto_all":
        return zh.approvalAutoAllLabel;
      case "auto_safe":
        return zh.approvalAutoSafeLabel;
      default:
        return zh.approvalAskLabel;
    }
  }

  const approvalOptions = createMemo(() => {
    const globalLabel = approvalPolicyShortLabel(normalizedGlobalApprovalPolicy());
    return [
      {
        key: "default",
        value: null as ConversationApprovalOverride,
        label: zh.approvalFollowDefault,
        desc: zh.approvalFollowDefaultDesc(globalLabel),
        tone: "default" as const,
      },
      {
        key: "ask",
        value: "ask" as ConversationApprovalOverride,
        label: zh.approvalAskLabel,
        desc: zh.approvalAskDesc,
        tone: "safe" as const,
      },
      {
        key: "auto_safe",
        value: "auto_safe" as ConversationApprovalOverride,
        label: zh.approvalAutoSafeLabel,
        desc: zh.approvalAutoSafeDesc,
        tone: "balanced" as const,
      },
      {
        key: "auto_all",
        value: "auto_all" as ConversationApprovalOverride,
        label: zh.approvalAutoAllLabel,
        desc: zh.approvalAutoAllDesc,
        tone: "danger" as const,
      },
    ];
  });

  const selectedApprovalOptionIndex = createMemo(() => {
    const override = props.approvalPolicyOverride ?? null;
    const idx = approvalOptions().findIndex((opt) => opt.value === override);
    return idx >= 0 ? idx : 0;
  });

  const approvalTriggerTitle = createMemo(() => {
    const effectiveLabel = approvalPolicyShortLabel(effectiveApprovalPolicy());
    if (isApprovalOverridden()) {
      return zh.approvalTriggerTitleOverride(
        effectiveLabel,
        approvalPolicyShortLabel(normalizedGlobalApprovalPolicy()),
      );
    }
    return zh.approvalTriggerTitleDefault(effectiveLabel);
  });

  const unsupportedEffortLabels = createMemo<string[]>(() => {
    const group = activeModelGroup();
    if (!group || group.supportedEfforts.length < 2) return [];
    return EFFORT_LEVELS.filter((lvl) => !group.variants[lvl.id]).map((lvl) => lvl.label);
  });

  const longPasteThreshold = () => props.longPasteThreshold ?? DEFAULT_LONG_PASTE_THRESHOLD;

  const hasAttachments = createMemo(
    () => activeImages().length > 0 || activeQuotes().length > 0 || activePastes().length > 0,
  );

  const hasDraftOrAttachments = createMemo(
    () => Boolean(props.value.trim()) || hasAttachments(),
  );

  const effectiveCanSend = createMemo(
    () => !props.disabled && !props.submissionBlocked && (props.canSend || (hasAttachments() && !props.pending)),
  );

  const canQueueNow = createMemo(
    () => !props.disabled && props.pending && hasDraftOrAttachments(),
  );

  // Keep effort state strictly synced to the real selected model variant
  createEffect(() => {
    const variantEff = activeVariantEffort();
    if (variantEff === null) return;
    setLocalEffort(variantEff);
    if (props.onSelectEffort) {
      const currentExternal = untrack(() => props.selectedEffort);
      if (currentExternal !== variantEff) {
        props.onSelectEffort(variantEff);
      }
    }
  });

  // Live 1s ticker only when cache expiry countdown is active
  createEffect(() => {
    const expires = props.cacheStatus?.expiresAtMs;
    if (!expires || typeof window === "undefined") return;
    setNowMs(Date.now());
    const id = window.setInterval(() => {
      setNowMs(Date.now());
    }, 1000);
    onCleanup(() => window.clearInterval(id));
  });

  function cancelApprovalPosFrame() {
    if (approvalPosFrame !== undefined) {
      cancelAnimationFrame(approvalPosFrame);
      approvalPosFrame = undefined;
    }
  }

  onCleanup(() => {
    if (stallCopyTimer !== undefined) clearTimeout(stallCopyTimer);
    cancelApprovalPosFrame();
    imgHover.dispose();
    quoteHover.dispose();
    queueHover.dispose();
  });

  function updateImages(next: ComposerImageAttachment[]) {
    const indexed = reindexImages(next);
    if (props.images === undefined) {
      setLocalImages(indexed);
    }
    props.onImagesChange?.(indexed);
  }

  function updateQuotes(next: ComposerQuoteAttachment[]) {
    const indexed = reindexQuotes(next);
    if (props.quotes === undefined) {
      setLocalQuotes(indexed);
    }
    props.onQuotesChange?.(indexed);
  }

  function updatePastes(next: PastedTextCapsule[]) {
    const indexed = reindexPastes(next);
    if (props.pastedBlocks === undefined) {
      setLocalPastes(indexed);
    }
    props.onPastedBlocksChange?.(indexed);
  }

  function updateQueue(next: QueuedMessage[]) {
    if (props.queuedMessages === undefined) {
      setLocalQueue(next);
    }
    props.onReorderQueue?.(next);
  }

  function selectEffort(effort: ReasoningEffort) {
    const group = activeModelGroup();
    if (group && group.supportedEfforts.length >= 2) {
      const variant = group.variants[effort];
      if (!variant) return;
      saveEffortForBaseModel(group.key, effort);
      setLocalEffort(effort);
      props.onSelectEffort?.(effort);
      if (variant.id !== props.selectedModel) {
        props.onSelectModel(variant.id);
      }
      return;
    }
    setLocalEffort(effort);
    props.onSelectEffort?.(effort);
  }

  function selectBaseModelGroup(group: BaseModelGroup) {
    const chosen = resolveVariantForGroup(group, effectiveEffort());
    if (chosen.effort !== null) {
      setLocalEffort(chosen.effort);
      if (group.supportedEfforts.length >= 2) {
        saveEffortForBaseModel(group.key, chosen.effort);
      }
      props.onSelectEffort?.(chosen.effort);
    }
    if (chosen.model.id !== props.selectedModel) {
      props.onSelectModel(chosen.model.id);
    }
  }

  function imageListSignature(list: readonly ComposerImageAttachment[]): string {
    return list.map((img) => `${img.id}:${img.index}`).join("|");
  }

  function quoteListSignature(list: readonly ComposerQuoteAttachment[]): string {
    return list.map((q) => `${q.id}:${q.index}:${q.text.length}`).join("|");
  }

  function serializeEditor(root: HTMLElement): {
    text: string;
    parts: DraftPart[];
    presentImgIds: Set<string>;
    presentQuoteIds: Set<string>;
  } {
    const presentImgIds = new Set<string>();
    const presentQuoteIds = new Set<string>();
    const parts: DraftPart[] = [];
    function add(part: DraftPart) {
      if (!part.text) return "";
      const previous = parts.at(-1);
      if (part.kind === "text" && previous?.kind === "text") previous.text += part.text;
      else parts.push(part);
      return part.text;
    }
    const walk = (node: Node): string => {
      if (node.nodeType === Node.TEXT_NODE) {
        return add({ kind: "text", text: (node.textContent ?? "").replace(/\u200b/g, "") });
      }
      if (node.nodeType !== Node.ELEMENT_NODE) return "";
      const el = node as HTMLElement;
      if (el.dataset.inlinePasteId || el.dataset.inlineConversationId) {
        return add({
          kind: el.dataset.inlinePasteId ? "paste" : "conversation",
          id: (el.dataset.inlinePasteId || el.dataset.inlineConversationId)!,
          text: el.dataset.inlineToken ?? "",
        });
      }
      const imgId = el.dataset.inlineImgId;
      if (imgId) {
        presentImgIds.add(imgId);
        const idx = el.dataset.inlineImgIndex || "1";
        return add({ kind: "image", id: imgId, text: `[Image #${idx}]` });
      }
      const quoteId = el.dataset.inlineQuoteId;
      if (quoteId) {
        presentQuoteIds.add(quoteId);
        const idx = el.dataset.inlineQuoteIndex || "1";
        return add({ kind: "quote", id: quoteId, text: `[Quote #${idx}]` });
      }
      const fileCitation = el.dataset.inlineFileCitation;
      if (fileCitation) {
        return add({ kind: "file", id: el.dataset.draftPartId ||= uid("file-tag"), text: fileCitation });
      }
      const slashCmd = el.dataset.inlineSlashCommand;
      if (slashCmd) {
        return add({ kind: "command", id: el.dataset.draftPartId ||= uid("command-tag"), text: slashCmd });
      }
      if (el.tagName === "BR") {
        return add({ kind: "text", text: "\n" });
      }
      let out = "";
      const children = Array.from(el.childNodes);
      for (let i = 0; i < children.length; i++) {
        const child = children[i];
        const isBlock =
          child.nodeType === Node.ELEMENT_NODE &&
          (child.nodeName === "DIV" || child.nodeName === "P");
        if (isBlock && out.length > 0 && !out.endsWith("\n")) {
          out += add({ kind: "text", text: "\n" });
        }
        out += walk(child);
      }
      return out;
    };
    let text = walk(root);
    // Strip single trailing browser sentinel newline when editor otherwise ends on a blank line
    if (text === "\n" && presentImgIds.size === 0 && presentQuoteIds.size === 0) {
      text = "";
      parts.length = 0;
    }
    return { text, parts, presentImgIds, presentQuoteIds };
  }

  function getEditorCaretOffset(root: HTMLElement, start = false, at?: Range): number {
    const sel = window.getSelection();
    if (!at && !sel?.rangeCount) return lastSyncedText.length;
    const range = at ?? sel!.getRangeAt(0);
    const container = start ? range.startContainer : range.endContainer;
    const boundary = start ? range.startOffset : range.endOffset;
    if (!root.contains(container)) return lastSyncedText.length;

    let offset = 0;
    let found = false;
    const visit = (node: Node) => {
      if (found) return;
      if (node === container) {
        if (node.nodeType === Node.TEXT_NODE) {
          offset += (node.textContent ?? "").slice(0, boundary).replace(/\u200b/g, "").length;
        } else {
          const children = Array.from(node.childNodes);
          for (let i = 0; i < Math.min(boundary, children.length); i++) {
            const child = children[i];
            if (child.nodeType === Node.TEXT_NODE) {
              offset += (child.textContent ?? "").replace(/\u200b/g, "").length;
            } else if (child.nodeType === Node.ELEMENT_NODE) {
              const el = child as HTMLElement;
              if (el.dataset.inlineToken) {
                offset += el.dataset.inlineToken.length;
              } else if (el.dataset.inlineImgId) {
                offset += `[Image #${el.dataset.inlineImgIndex || "1"}]`.length;
              } else if (el.dataset.inlineQuoteId) {
                offset += `[Quote #${el.dataset.inlineQuoteIndex || "1"}]`.length;
              } else if (el.dataset.inlineFileCitation) {
                offset += el.dataset.inlineFileCitation.length;
              } else if (el.dataset.inlineSlashCommand) {
                offset += el.dataset.inlineSlashCommand.length;
              } else if (el.tagName === "BR") {
                offset += 1;
              } else {
                offset += serializeEditor(el).text.length;
              }
            }
          }
        }
        found = true;
        return;
      }
      if (node.nodeType === Node.TEXT_NODE) {
        offset += (node.textContent ?? "").replace(/\u200b/g, "").length;
        return;
      }
      if (node.nodeType === Node.ELEMENT_NODE) {
        const el = node as HTMLElement;
        if (el.dataset.inlineToken) {
          offset += el.dataset.inlineToken.length;
          return;
        }
        if (el.dataset.inlineImgId) {
          offset += `[Image #${el.dataset.inlineImgIndex || "1"}]`.length;
          return;
        }
        if (el.dataset.inlineQuoteId) {
          offset += `[Quote #${el.dataset.inlineQuoteIndex || "1"}]`.length;
          return;
        }
        if (el.dataset.inlineFileCitation) {
          offset += el.dataset.inlineFileCitation.length;
          return;
        }
        if (el.dataset.inlineSlashCommand) {
          offset += el.dataset.inlineSlashCommand.length;
          return;
        }
        if (el.tagName === "BR") {
          offset += 1;
          return;
        }
        for (const child of Array.from(el.childNodes)) {
          visit(child);
          if (found) return;
        }
      }
    };
    visit(root);
    return offset;
  }

  function editorRangeAtOffset(root: HTMLElement, targetOffset: number): Range {
    const clamped = Math.max(0, targetOffset);
    let remaining = clamped;
    const range = document.createRange();
    let placed = false;

    const placeIn = (parent: Node) => {
      const children = Array.from(parent.childNodes);
      for (let i = 0; i < children.length; i++) {
        const child = children[i];
        if (child.nodeType === Node.TEXT_NODE) {
          const text = child.textContent ?? "";
          const length = text.replace(/\u200b/g, "").length;
          if (remaining <= length) {
            let domOffset = 0;
            for (let units = 0; domOffset < text.length && units < remaining; domOffset++) {
              if (text[domOffset] !== "\u200b") units++;
            }
            range.setStart(child, domOffset);
            range.collapse(true);
            placed = true;
            return;
          }
          remaining -= length;
        } else if (child.nodeType === Node.ELEMENT_NODE) {
          const el = child as HTMLElement;
          if (
            el.dataset.inlineToken ||
            el.dataset.inlineImgId ||
            el.dataset.inlineQuoteId ||
            el.dataset.inlineFileCitation ||
            el.dataset.inlineSlashCommand
          ) {
            const tokenLen = el.dataset.inlineToken?.length ?? (el.dataset.inlineImgId
              ? `[Image #${el.dataset.inlineImgIndex || "1"}]`.length
              : el.dataset.inlineQuoteId
                ? `[Quote #${el.dataset.inlineQuoteIndex || "1"}]`.length
                : el.dataset.inlineFileCitation
                  ? el.dataset.inlineFileCitation.length
                  : (el.dataset.inlineSlashCommand ?? "").length);
            if (remaining <= tokenLen) {
              range.setStart(parent, remaining === 0 ? i : i + 1);
              range.collapse(true);
              placed = true;
              return;
            }
            remaining -= tokenLen;
          } else if (el.tagName === "BR") {
            if (remaining <= 1) {
              range.setStart(parent, remaining === 0 ? i : i + 1);
              range.collapse(true);
              placed = true;
              return;
            }
            remaining -= 1;
          } else {
            placeIn(el);
            if (placed) return;
          }
        }
      }
    };

    placeIn(root);
    if (!placed) {
      range.selectNodeContents(root);
      range.collapse(false);
    }
    return range;
  }

  function setEditorCaretOffset(root: HTMLElement, targetOffset: number) {
    const sel = window.getSelection();
    if (!sel) return;
    const range = editorRangeAtOffset(root, targetOffset);
    sel.removeAllRanges();
    sel.addRange(range);
    savedRange = range.cloneRange();
  }

  function saveCurrentSelection() {
    if (!editorEl) return;
    const sel = window.getSelection();
    if (sel && sel.rangeCount > 0 && editorEl.contains(sel.getRangeAt(0).commonAncestorContainer)) {
      savedRange = sel.getRangeAt(0).cloneRange();
    }
  }

  function editorSelection(): DraftSelection {
    const live = window.getSelection();
    if (editorEl && (!live?.rangeCount || !editorEl.contains(live.getRangeAt(0).commonAncestorContainer)) && lastOrdered) {
      return lastOrdered.selection;
    }
    return editorEl
      ? { start: getEditorCaretOffset(editorEl, true), end: getEditorCaretOffset(editorEl) }
      : { start: 0, end: 0 };
  }

  function restoreEditorSelection(selection: DraftSelection) {
    if (!editorEl) return;
    setEditorCaretOffset(editorEl, selection.start);
    const start = savedRange?.cloneRange();
    setEditorCaretOffset(editorEl, selection.end);
    const end = savedRange?.cloneRange();
    if (!start || !end) return;
    start.setEnd(end.endContainer, end.endOffset);
    const current = window.getSelection();
    current?.removeAllRanges();
    current?.addRange(start);
    savedRange = start.cloneRange();
  }

  function recordOrdered(parts: DraftPart[], selection = editorSelection()) {
    const previous = lastOrdered;
    lastOrdered = { version: 1, revision: (previous?.revision ?? 0) + 1, parts, selection };
    props.onOrderedChange?.(lastOrdered);
    return lastOrdered;
  }

  function currentDraft(): ComposerDraft {
    const serialized = editorEl ? serializeEditor(editorEl) : undefined;
    const rawText = serialized?.text ?? props.value;
    return {
      rawText,
      ordered: serialized ? {
        version: 1, revision: lastOrdered?.revision ?? 0,
        parts: serialized.parts, selection: editorSelection(),
      } : lastOrdered,
      images: activeImages(),
      quotes: activeQuotes(),
      pastedBlocks: activePastes(),
    };
  }

  function applyDraft(draft: ComposerDraft, selection = draft.ordered?.selection) {
    batch(() => {
      props.onInput(draft.rawText);
      lastOrdered = draft.ordered;
      props.onOrderedChange?.(draft.ordered);
      updateImages([...draft.images]);
      updateQuotes([...draft.quotes]);
      updatePastes([...draft.pastedBlocks]);
      if (editorEl) {
        renderEditorFromState(editorEl, draft.rawText, draft.images, draft.quotes, draft.ordered);
        if (selection) restoreEditorSelection(selection);
        else setEditorCaretOffset(editorEl, lastSyncedText.length);
        setCaretPos(getEditorCaretOffset(editorEl));
      }
    });
  }

  function rememberEdit() {
    if (isComposing) return;
    undo.push(snapshotComposerDraft("undo", currentDraft()));
    if (undo.length > 50) undo.shift();
    redo.length = 0;
  }

  function revisitEdit(isRedo: boolean) {
    const next = (isRedo ? redo : undo).pop();
    if (!next) return;
    (isRedo ? undo : redo).push(snapshotComposerDraft("undo", currentDraft()));
    applyDraft(next);
  }

  function replaceDraftSelection(parts: readonly DraftPart[], images: readonly ComposerImageAttachment[] = [], quotes: readonly ComposerQuoteAttachment[] = [], pastes: readonly PastedTextCapsule[] = [], selection?: DraftSelection) {
    const draft = currentDraft();
    const ordered = draft.ordered;
    if (!ordered) return;
    rememberEdit();
    const { start, end } = selection ?? ordered.selection;
    const combined = [...sliceDraftParts(ordered.parts, 0, start), ...parts, ...sliceDraftParts(ordered.parts, end, draft.rawText.length)];
    const byImage = new Map([...draft.images, ...images].map((item) => [item.id, item]));
    const byQuote = new Map([...draft.quotes, ...quotes].map((item) => [item.id, item]));
    const allPastes = [...draft.pastedBlocks, ...pastes];
    const byPaste = new Map(allPastes.map((item) => [item.id, item]));
    const nextImages: ComposerImageAttachment[] = [];
    const nextQuotes: ComposerQuoteAttachment[] = [];
    const nextPastes: PastedTextCapsule[] = [];
    let caret = 0;
    const caretPart = sliceDraftParts(ordered.parts, 0, start).length + parts.length;
    const nextParts = combined.map((part, i): DraftPart => {
      if (part.kind === "image") {
        const item = byImage.get(part.id);
        if (item) {
          const index = nextImages.length + 1;
          nextImages.push({ ...item, index });
          part = { ...part, text: `[Image #${index}]` };
        }
      } else if (part.kind === "quote") {
        const item = byQuote.get(part.id);
        if (item) {
          const index = nextQuotes.length + 1;
          nextQuotes.push({ ...item, index });
          part = { ...part, text: `[Quote #${index}]` };
        }
      } else if (part.kind === "paste") {
        const item = byPaste.get(part.id);
        if (item) {
          const index = nextPastes.length + 1;
          nextPastes.push({ ...item, index });
          part = { ...part, text: item.label ?? `[附件 #${index}]` };
        }
      }
      if (i < caretPart) caret += part.text.length;
      return part;
    });
    const next: OrderedDraft = { version: 1, revision: ordered.revision + 1, parts: nextParts, selection: { start: caret, end: caret } };
    const inline = new Set([...ordered.parts, ...parts].flatMap((part) => part.kind === "paste" ? [part.id] : []));
    for (const paste of allPastes) {
      if (!inline.has(paste.id)) nextPastes.push({ ...paste, index: nextPastes.length + 1 });
    }
    applyDraft({ ...draft, rawText: orderedDraftText(next), ordered: next, images: nextImages, quotes: nextQuotes, pastedBlocks: nextPastes });
  }

  function copyDraftSelection(event: ClipboardEvent, cut = false) {
    const draft = currentDraft();
    const selected = draft.ordered?.selection;
    if (!draft.ordered || !selected || selected.start === selected.end || !event.clipboardData) return;
    const parts = sliceDraftParts(draft.ordered.parts, selected.start, selected.end);
    const text = parts.map((part) => part.kind === "quote" ? draft.quotes.find((quote) => quote.id === part.id)?.text ?? part.text :
      part.kind === "paste" ? draft.pastedBlocks.find((paste) => paste.id === part.id)?.text ?? part.text : part.text).join("");
    event.preventDefault();
    event.clipboardData.setData("text/plain", text);
    const id = uid("clipboard");
    event.clipboardData.setData(COMPOSER_CLIPBOARD_TYPE, id);
    composerClipboard = { id, text, draft: { ...draft, ordered: { ...draft.ordered, parts } }, scope: props.mentionScope };
    if (cut && !props.disabled) replaceDraftSelection([]);
  }

  function createInlineImageChipEl(img: ComposerImageAttachment): HTMLSpanElement {
    const chip = document.createElement("span");
    chip.className = "chat-composer-inline-img";
    chip.contentEditable = "false";
    chip.dataset.inlineImgId = img.id;
    chip.dataset.inlineImgIndex = String(img.index);

    const thumb = document.createElement("img");
    thumb.className = "chat-composer-inline-img-thumb";
    thumb.src = img.previewUrl;
    thumb.alt = img.name;
    thumb.draggable = false;

    const label = document.createElement("span");
    label.className = "chat-composer-inline-img-text";
    label.textContent = copy.imageLabel(img.index);

    const del = document.createElement("button");
    del.type = "button";
    del.className = "chat-composer-inline-img-del";
    del.setAttribute("aria-label", copy.removeImage(img.index));
    del.title = copy.removeAttachment(img.name);
    del.textContent = "×";
    del.addEventListener("mousedown", (e) => {
      e.preventDefault();
      e.stopPropagation();
    });
    del.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      imgHover.clear();
      rememberEdit();
      chip.remove();
      syncFromEditor();
      editorEl?.focus();
    });

    chip.addEventListener("mouseenter", () => {
      if (props.disabled || !chip.isConnected) return;
      quoteHover.clear();
      queueHover.clear();
      const rect = chip.getBoundingClientRect();
      const left = Math.max(12, Math.min(rect.left, window.innerWidth - 260));
      const top = Math.max(12, rect.top - 10);
      imgHover.show({ img, left, top, anchor: chip });
    });
    chip.addEventListener("mouseleave", () => {
      imgHover.hide((cur) => cur.img.id === img.id && cur.anchor === chip);
    });
    if (props.onOpenLightbox) {
      chip.style.cursor = "pointer";
    }
    chip.addEventListener("click", (e) => {
      if (props.disabled || !props.onOpenLightbox) return;
      if (e.target instanceof Node && del.contains(e.target)) return;
      e.preventDefault();
      e.stopPropagation();
      imgHover.clear();
      const latest = activeImages().find((item) => item.id === img.id) ?? img;
      props.onOpenLightbox({
        kind: "image",
        src: latest.previewUrl,
        alt: latest.name,
        title: latest.name || copy.imageLabel(latest.index),
        filename: latest.name,
      });
    });

    chip.append(thumb, label, del);
    return chip;
  }

  function createInlineQuoteChipEl(quote: ComposerQuoteAttachment): HTMLSpanElement {
    const chip = document.createElement("span");
    chip.className = "chat-composer-inline-quote";
    chip.contentEditable = "false";
    chip.dataset.inlineQuoteId = quote.id;
    chip.dataset.inlineQuoteIndex = String(quote.index);

    const mark = document.createElement("span");
    mark.className = "chat-composer-inline-quote-mark";
    mark.setAttribute("aria-hidden", "true");
    mark.textContent = "❝";

    const textEl = document.createElement("span");
    textEl.className = "chat-composer-inline-quote-text";
    textEl.textContent = formatQuotePreview(quote.text);

    const del = document.createElement("button");
    del.type = "button";
    del.className = "chat-composer-inline-quote-del";
    del.setAttribute("aria-label", zh.createInlineQuoteChipEl(quote.index));
    del.title = zh.createInlineQuoteChipEl2;
    del.textContent = "×";
    del.addEventListener("mousedown", (e) => {
      e.preventDefault();
      e.stopPropagation();
    });
    del.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      quoteHover.clear();
      rememberEdit();
      chip.remove();
      syncFromEditor();
      editorEl?.focus();
    });

    chip.addEventListener("mouseenter", () => {
      if (props.disabled || !chip.isConnected) return;
      imgHover.clear();
      queueHover.clear();
      const rect = chip.getBoundingClientRect();
      const left = Math.max(12, Math.min(rect.left, window.innerWidth - 360));
      const top = Math.max(12, rect.top - 10);
      quoteHover.show({ quote, left, top, anchor: chip });
    });
    chip.addEventListener("mouseleave", () => {
      quoteHover.hide((cur) => cur.quote.id === quote.id && cur.anchor === chip);
    });

    chip.append(mark, textEl, del);
    return chip;
  }

  function createInlineFileChipEl(citation: string): HTMLSpanElement {
    const displayPath = extractCitationDisplayPath(citation);
    const iconPath = parseFileLocation(displayPath).path;
    const baseName = iconPath.split(/[\\/]/).filter(Boolean).at(-1) || displayPath;
    const isDir = /[\\/]$/.test(iconPath);

    const chip = document.createElement("span");
    chip.className = "chat-composer-inline-file";
    chip.contentEditable = "false";
    chip.dataset.inlineFileCitation = citation;
    chip.title = displayPath;
    const icon = document.createElement("span");
    icon.className = "chat-composer-inline-file-icon";
    icon.setAttribute("aria-hidden", "true");
    // FileTypeIcon is static for this citation; dispose its temporary root immediately so imperative inserts leak nothing.
    const glyph = createRoot((dispose) => {
      const node = FileTypeIcon({ name: baseName, directory: isDir, size: 12 });
      dispose();
      return node;
    });
    if (glyph instanceof Node) icon.append(glyph);

    const nameEl = document.createElement("span");
    nameEl.className = "chat-composer-inline-file-name";
    nameEl.textContent = baseName;

    const del = document.createElement("button");
    del.type = "button";
    del.className = "chat-composer-inline-file-del";
    del.setAttribute("aria-label", `移除文件引用 ${baseName}`);
    del.title = "移除文件引用";
    del.textContent = "×";
    del.addEventListener("mousedown", (e) => {
      e.preventDefault();
      e.stopPropagation();
    });
    del.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      const next = chip.nextSibling;
      rememberEdit();
      if (next && next.nodeType === Node.TEXT_NODE && next.textContent?.startsWith(" ")) {
        next.textContent = next.textContent.slice(1);
      }
      chip.remove();
      syncFromEditor();
      editorEl?.focus();
    });
    // Keep the chip's buttons out of the editor's key routing (Enter/Tab must
    // never send, wrap lines or drive autocomplete from inside a chip).
    del.addEventListener("keydown", (e) => e.stopPropagation());

    if (props.onOpenFileCitation) {
      const open = document.createElement("button");
      open.type = "button";
      open.className = "chat-composer-inline-file-open";
      open.title = displayPath;
      open.setAttribute("aria-label", `打开文件引用 ${baseName}`);
      open.append(icon, nameEl);
      open.addEventListener("mousedown", (e) => {
        e.preventDefault();
        e.stopPropagation();
      });
      open.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        const scope = props.mentionConversationKey;
        props.onOpenFileCitation?.(citation, () => chip.isConnected && props.mentionConversationKey === scope);
      });
      open.addEventListener("keydown", (e) => e.stopPropagation());
      chip.append(open, del);
    } else {
      chip.append(icon, nameEl, del);
    }
    return chip;
  }

  function createInlineSlashChipEl(token: string): HTMLSpanElement {
    const cleanToken = token.startsWith("/") ? token : `/${token}`;
    const name = cleanToken.slice(1);
    const desc = lookupSlashCommandDescription(cleanToken, effectiveSlashCommands());

    const chip = document.createElement("span");
    chip.className = "chat-composer-inline-slash";
    chip.contentEditable = "false";
    chip.dataset.inlineSlashCommand = cleanToken;
    chip.title = desc ? `${cleanToken} - ${desc}` : cleanToken;

    const prefix = document.createElement("span");
    prefix.className = "chat-composer-inline-slash-prefix";
    prefix.setAttribute("aria-hidden", "true");
    prefix.textContent = "/";

    const nameEl = document.createElement("span");
    nameEl.className = "chat-composer-inline-slash-name";
    nameEl.textContent = name;

    const del = document.createElement("button");
    del.type = "button";
    del.className = "chat-composer-inline-slash-del";
    del.setAttribute("aria-label", `移除斜杠命令 ${cleanToken}`);
    del.title = "移除斜杠命令";
    del.textContent = "×";
    del.addEventListener("mousedown", (e) => {
      e.preventDefault();
      e.stopPropagation();
    });
    del.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      const next = chip.nextSibling;
      rememberEdit();
      if (next && next.nodeType === Node.TEXT_NODE && next.textContent?.startsWith(" ")) {
        next.textContent = next.textContent.slice(1);
      }
      chip.remove();
      syncFromEditor();
      editorEl?.focus();
    });

    chip.append(prefix, nameEl, del);
    return chip;
  }

  function appendTextNodesWithBreaks(parent: Node, text: string) {
    const parts = text.split("\n");
    for (let i = 0; i < parts.length; i++) {
      if (parts[i]) {
        parent.appendChild(document.createTextNode(parts[i]));
      }
      if (i < parts.length - 1) {
        parent.appendChild(document.createElement("br"));
      }
    }
  }

  function renderEditorFromState(
    root: HTMLElement,
    text: string,
    images: readonly ComposerImageAttachment[],
    quotes: readonly ComposerQuoteAttachment[] = [],
    ordered?: OrderedDraft,
  ) {
    const frag = document.createDocumentFragment();
    const usedImgIds = new Set<string>();
    const usedQuoteIds = new Set<string>();
    const structured = ordered && orderedDraftText(ordered) === text;
    if (structured) {
      for (const part of ordered.parts) {
        let chip: HTMLElement | undefined;
        if (part.kind === "image") {
          const image = images.find((item) => item.id === part.id);
          if (image) {
            chip = createInlineImageChipEl(image);
            usedImgIds.add(image.id);
          }
        } else if (part.kind === "quote") {
          const quote = quotes.find((item) => item.id === part.id);
          if (quote) {
            chip = createInlineQuoteChipEl(quote);
            usedQuoteIds.add(quote.id);
          }
        } else if (part.kind === "file") chip = createInlineFileChipEl(part.text);
        else if (part.kind === "command") chip = createInlineSlashChipEl(part.text);
        else if (part.kind === "paste" || part.kind === "conversation") {
          const token = document.createElement("button");
          token.type = "button";
          token.className = "chat-composer-inline-file";
          token.contentEditable = "false";
          token.dataset.inlineToken = part.text;
          token.title = part.text;
          token.textContent = part.text;
          if (part.kind === "conversation") token.dataset.inlineConversationId = part.id;
          else {
            token.dataset.inlinePasteId = part.id;
            token.addEventListener("click", () => {
              const paste = activePastes().find((item) => item.id === part.id);
              if (paste) openPasteModal(paste);
            });
          }
          chip = token;
        }
        if (chip && part.kind !== "text") {
          chip.dataset.draftPartId = part.id;
          frag.append(chip);
        } else appendTextNodesWithBreaks(frag, part.text);
      }
    }
    if (!structured) appendTextNodesWithBreaks(frag, text);

    // Ensure any externally attached quotes/images without inline markers still appear inside the box
    const unplacedQuotes = quotes.filter((q) => !usedQuoteIds.has(q.id));
    if (unplacedQuotes.length > 0) {
      const prefixFrag = document.createDocumentFragment();
      for (const q of unplacedQuotes) {
        prefixFrag.appendChild(createInlineQuoteChipEl(q));
        prefixFrag.appendChild(document.createTextNode(" "));
      }
      frag.insertBefore(prefixFrag, frag.firstChild);
    }

    const unplacedImgs = images.filter((img) => !usedImgIds.has(img.id));
    if (unplacedImgs.length > 0) {
      if (text.length > 0 && !text.endsWith(" ") && !text.endsWith("\n")) {
        frag.appendChild(document.createTextNode(" "));
      }
      for (const img of unplacedImgs) {
        frag.appendChild(createInlineImageChipEl(img));
        frag.appendChild(document.createTextNode(" "));
      }
    }

    savedRange = null;
    dismissInlineHoverPreviews();
    root.replaceChildren(frag);
    for (const chip of root.querySelectorAll<HTMLElement>("[data-draft-part-id], [data-inline-img-id], [data-inline-quote-id]")) {
      chip.draggable = true;
      chip.addEventListener("dragstart", (event) => {
        dismissInlineHoverPreviews();
        draggingTag = chip.dataset.draftPartId ?? chip.dataset.inlineImgId ?? chip.dataset.inlineQuoteId;
        event.dataTransfer?.setData(COMPOSER_TAG_DRAG, draggingTag ?? "");
        if (event.dataTransfer) event.dataTransfer.effectAllowed = "move";
        event.stopPropagation();
      });
      chip.addEventListener("dragend", clearTagDrag);
    }
    const { text: serialized } = serializeEditor(root);
    lastSyncedText = serialized;
    lastSyncedImgSig = imageListSignature(images);
    lastSyncedQuoteSig = quoteListSignature(quotes);
    setIsEditorEmpty(serialized.length === 0 && images.length === 0 && quotes.length === 0);
  }

  function reindexInlineChipsInDom(root: HTMLElement, nextImages: readonly ComposerImageAttachment[]) {
    const byId = new Map(nextImages.map((img) => [img.id, img]));
    const chips = root.querySelectorAll<HTMLElement>("[data-inline-img-id]");
    chips.forEach((chip) => {
      const id = chip.dataset.inlineImgId;
      if (!id) return;
      const img = byId.get(id);
      if (!img) {
        chip.remove();
        return;
      }
      chip.dataset.inlineImgIndex = String(img.index);
      const label = chip.querySelector(".chat-composer-inline-img-text");
      if (label) label.textContent = copy.imageLabel(img.index);
      const del = chip.querySelector<HTMLButtonElement>(".chat-composer-inline-img-del");
      if (del) del.setAttribute("aria-label", copy.removeImage(img.index));
    });
  }

  function reindexInlineQuotesInDom(root: HTMLElement, nextQuotes: readonly ComposerQuoteAttachment[]) {
    const byId = new Map(nextQuotes.map((q) => [q.id, q]));
    const chips = root.querySelectorAll<HTMLElement>("[data-inline-quote-id]");
    chips.forEach((chip) => {
      const id = chip.dataset.inlineQuoteId;
      if (!id) return;
      const quote = byId.get(id);
      if (!quote) {
        chip.remove();
        return;
      }
      chip.dataset.inlineQuoteIndex = String(quote.index);
      const del = chip.querySelector<HTMLButtonElement>(".chat-composer-inline-quote-del");
      if (del) del.setAttribute("aria-label", zh.createInlineQuoteChipEl(quote.index));
    });
  }

  function syncFromEditor() {
    if (!editorEl) return;
    historyCursors.delete(props.mentionConversationKey ?? "");
    let { text, parts, presentImgIds, presentQuoteIds } = serializeEditor(editorEl);
    const currentImages = activeImages();
    const survivingImgs = currentImages.filter((img) => presentImgIds.has(img.id));
    let finalImages = currentImages;
    if (survivingImgs.length !== currentImages.length) {
      const reindexed = reindexImages(survivingImgs);
      finalImages = reindexed;
      reindexInlineChipsInDom(editorEl, reindexed);
      lastSyncedImgSig = imageListSignature(reindexed);
      if (props.images === undefined) {
        setLocalImages(reindexed);
      }
      props.onImagesChange?.(reindexed);
    }
    imgHover.syncLiveness((cur) => presentImgIds.has(cur.img.id));

    const currentQuotes = activeQuotes();
    const survivingQuotes = currentQuotes.filter((q) => presentQuoteIds.has(q.id));
    let finalQuotes = currentQuotes;
    if (survivingQuotes.length !== currentQuotes.length) {
      const reindexed = reindexQuotes(survivingQuotes);
      finalQuotes = reindexed;
      reindexInlineQuotesInDom(editorEl, reindexed);
      lastSyncedQuoteSig = quoteListSignature(reindexed);
      if (props.quotes === undefined) {
        setLocalQuotes(reindexed);
      }
      props.onQuotesChange?.(reindexed);
    }
    quoteHover.syncLiveness((cur) => presentQuoteIds.has(cur.quote.id));

    if (finalImages !== currentImages || finalQuotes !== currentQuotes) {
      ({ text, parts } = serializeEditor(editorEl));
    }
    const previousInlinePastes = new Set(lastOrdered?.parts.flatMap((part) => part.kind === "paste" ? [part.id] : []));
    const presentPastes = new Set(parts.flatMap((part) => part.kind === "paste" ? [part.id] : []));
    const survivingPastes = activePastes().filter((paste) => !previousInlinePastes.has(paste.id) || presentPastes.has(paste.id));
    if (survivingPastes.length !== activePastes().length) updatePastes(survivingPastes);
    if (!editorEl.querySelector("[data-inline-slash-command]")) {
      const typedSlash = parseLeadingSlashCommand(text);
      if (typedSlash && typedSlash.leadingWhitespace.length === 0 && typedSlash.hasTrailingWhitespace) {
        const currentCaret = getEditorCaretOffset(editorEl);
        const commandParts: DraftPart[] = [
          { kind: "command", id: uid("command-tag"), text: typedSlash.token },
          ...sliceDraftParts(parts, typedSlash.tokenEnd, text.length),
        ];
        const ordered = recordOrdered(commandParts, { start: currentCaret, end: currentCaret });
        renderEditorFromState(editorEl, text, finalImages, finalQuotes, ordered);
        setEditorCaretOffset(editorEl, currentCaret);
        setAcDismissed(false);
        setCaretPos(currentCaret);
        saveCurrentSelection();
        props.onInput(text);
        return;
      }
    }
    lastSyncedText = text;
    setIsEditorEmpty(text.length === 0 && finalImages.length === 0 && finalQuotes.length === 0);
    setAcDismissed(false);
    setCaretPos(getEditorCaretOffset(editorEl));
    saveCurrentSelection();
    recordOrdered(parts);
    props.onInput(text);
  }

  function insertPlainTextAtCaret(text: string) {
    if (!editorEl) return;
    editorEl.focus();
    const sel = window.getSelection();
    let range: Range;
    if (sel && sel.rangeCount > 0 && editorEl.contains(sel.getRangeAt(0).commonAncestorContainer)) {
      range = sel.getRangeAt(0);
    } else if (savedRange && editorEl.contains(savedRange.commonAncestorContainer)) {
      range = savedRange.cloneRange();
    } else {
      range = document.createRange();
      range.selectNodeContents(editorEl);
      range.collapse(false);
    }
    range.deleteContents();
    const frag = document.createDocumentFragment();
    appendTextNodesWithBreaks(frag, text);
    const lastNode = frag.lastChild;
    range.insertNode(frag);
    if (lastNode && sel) {
      const nextRange = document.createRange();
      nextRange.setStartAfter(lastNode);
      nextRange.collapse(true);
      sel.removeAllRanges();
      sel.addRange(nextRange);
      savedRange = nextRange.cloneRange();
    }
    syncFromEditor();
  }

  onMount(() => {
    props.nativeDropRef?.({
      append(scope, parts, quotes, pastes) {
        if (!editorEl?.isConnected || props.disabled || props.mentionConversationKey !== scope || lastScope !== scope) return "unavailable";
        if (isComposing || editingPasteId()) return "busy";
        const raw = currentDraft().rawText;
        editorEl.focus({ preventScroll: true });
        replaceDraftSelection(draftAppendSuffix(raw, parts), [], quotes, pastes, { start: raw.length, end: raw.length });
        return "applied";
      },
      locate(point) {
        const target = locateDrop(point);
        return target && { start: target.offset, end: target.offset };
      },
      insert(selection, parts, images, pastes) {
        if (!editorEl?.isConnected || props.disabled) return;
        const at = selection ?? editorSelection();
        editorEl.focus();
        replaceDraftSelection(parts, images, [], pastes, at);
      },
    });
    onCleanup(() => props.nativeDropRef?.(undefined));
    if (editorEl) {
      lastScope = props.mentionConversationKey;
      lastOrdered = props.ordered;
      renderEditorFromState(editorEl, props.value ?? "", activeImages(), activeQuotes(), lastOrdered);
    }
    const onSelection = () => {
      if (editorEl && document.activeElement === editorEl && !isComposing) syncCaret();
    };
    document.addEventListener("selectionchange", onSelection);
    onCleanup(() => document.removeEventListener("selectionchange", onSelection));
  });

  createEffect(() => {
    const val = props.value ?? "";
    const imgs = activeImages();
    const quotes = activeQuotes();
    const imgSig = imageListSignature(imgs);
    const quoteSig = quoteListSignature(quotes);
    const ordered = props.ordered;
    const scope = props.mentionConversationKey;
    if (!editorEl || isComposing) return;
    if (scope !== lastScope || val !== lastSyncedText || imgSig !== lastSyncedImgSig || quoteSig !== lastSyncedQuoteSig) {
      const hadFocus = document.activeElement === editorEl;
      if (scope !== lastScope) {
        undo.length = 0;
        redo.length = 0;
      }
      lastScope = scope;
      lastOrdered = ordered;
      renderEditorFromState(editorEl, val, imgs, quotes, ordered);
      if (hadFocus) {
        restoreEditorSelection(ordered?.selection ?? { start: lastSyncedText.length, end: lastSyncedText.length });
      }
    }
  });

  // Image attachments (paste, drag-and-drop, file picker) -> inline inside editor
  async function ingestImageFiles(files: readonly File[]) {
    const imageFiles = files.filter((f) => f.type.startsWith("image/"));
    if (imageFiles.length === 0) return;

    const conversation = props.mentionConversationKey;
    const startDraft = lastSyncedText;
    const selection = editorSelection();
    const added: ComposerImageAttachment[] = [];
    for (const file of imageFiles) {
      try {
        const dataUrl = await readFileAsDataUrl(file);
        const commaIdx = dataUrl.indexOf(",");
        const base64 = commaIdx >= 0 ? dataUrl.slice(commaIdx + 1) : dataUrl;
        added.push({
          id: uid("img"),
          index: 0,
          name: file.name || `image-${Date.now()}.png`,
          mimeType: file.type || "image/png",
          base64,
          previewUrl: dataUrl,
        });
      } catch {
        // Ignore unreadable image file
      }
    }
    if (added.length === 0 || props.mentionConversationKey !== conversation || !editorEl?.isConnected) return;
    const at = startDraft === lastSyncedText ? selection : editorSelection();
    editorEl.focus();
    replaceDraftSelection(added.flatMap((image): DraftPart[] => [
      { kind: "image", id: image.id, text: "[Image #1]" }, { kind: "text", text: " " },
    ]), added, [], [], at);
  }

  async function handlePaste(event: ClipboardEvent) {
    setPasteNotice("");
    if (props.disabled) return;
    const cd = event.clipboardData;
    if (!cd) return;
    const bypass = bypassPasteFold;
    bypassPasteFold = false;

    const imgFiles: File[] = [];
    if (cd.items) {
      for (let i = 0; i < cd.items.length; i++) {
        const item = cd.items[i];
        if (item.kind === "file" && item.type.startsWith("image/")) {
          const f = item.getAsFile();
          if (f) imgFiles.push(f);
        }
      }
    } else if (cd.files) {
      for (let i = 0; i < cd.files.length; i++) {
        const f = cd.files[i];
        if (f.type.startsWith("image/")) imgFiles.push(f);
      }
    }

    if (imgFiles.length > 0) {
      event.preventDefault();
      void ingestImageFiles(imgFiles);
      return;
    }

    const pastedText = cd.getData("text/plain");
    event.preventDefault();
    if (!pastedText) return;
    const copied = composerClipboard;
    if (!bypass && copied?.text === pastedText && copied.id === cd.getData(COMPOSER_CLIPBOARD_TYPE) && copied.draft.ordered) {
      const scope = props.mentionScope;
      const sameScope = copied.scope?.host === scope?.host && copied.scope?.project === scope?.project;
      const editor = editorEl;
      const key = props.mentionConversationKey;
      const revision = lastOrdered?.revision;
      const value = lastSyncedText;
      const at = editorSelection();
      const directories = new Map<string, Promise<{ name: string; directory: boolean }[]>>();
      let invalidRefs = false;
      const ids = new Map<string, string>();
      const parts = await Promise.all(copied.draft.ordered.parts.map(async (part): Promise<DraftPart> => {
        if (part.kind === "text") return part;
        const id = uid(part.kind);
        ids.set(part.id, id);
        if (part.kind === "file" && !sameScope) {
          const ref = crossProjectCitation(part.text, copied.scope, scope, parseFileLocation);
          if (scope && ref) {
            let entries = directories.get(ref.parent);
            if (!entries) {
              entries = invoke<{ name: string; directory: boolean }[]>("list_project_dir", { ...scope, path: ref.parent }).catch(() => []);
              directories.set(ref.parent, entries);
            }
            if ((await entries).some((entry) => entry.name === ref.name && (ref.directory === undefined || ref.directory === entry.directory))) {
              return { ...part, id, text: ref.citation };
            }
          }
          invalidRefs = true;
          return { kind: "text", text: part.text.replaceAll("@", "＠") };
        }
        return { ...part, id };
      }));
      if (!editor?.isConnected || key !== props.mentionConversationKey || props.disabled) return;
      if (revision !== lastOrdered?.revision || value !== lastSyncedText) {
        setPasteNotice(copy.pasteDraftChanged);
        return;
      }
      setPasteNotice(invalidRefs ? copy.pasteInvalidFileReference : "");
      replaceDraftSelection(
        parts,
        copied.draft.images.flatMap((item) => ids.has(item.id) ? [{ ...item, id: ids.get(item.id)! }] : []),
        copied.draft.quotes.flatMap((item) => ids.has(item.id) ? [{ ...item, id: ids.get(item.id)! }] : []),
        copied.draft.pastedBlocks.flatMap((item) => ids.has(item.id) ? [{ ...item, id: ids.get(item.id)! }] : []),
        at,
      );
      return;
    }
    if (!bypass && longPasteThreshold() > 0 && pastedText.length > longPasteThreshold()) {
      const lineCount = pastedText.split(/\r?\n/).length;
      const capsule: PastedTextCapsule = {
        id: uid("paste"),
        index: activePastes().length + 1,
        text: pastedText,
        charCount: pastedText.length,
        lineCount,
      };
      replaceDraftSelection([{ kind: "paste", id: capsule.id, text: `[附件 #${capsule.index}]` }], [], [], [capsule]);
      return;
    }
    rememberEdit();
    insertPlainTextAtCaret(pastedText);
  }

  function formatConversationMention(item: MentionConversationItem): string {
    const cleanTitle = (item.title || zh.cleanTitle).replace(/[\r\n]+/g, " ").trim().slice(0, 60);
    return zh.formatConversationMention(cleanTitle, item.cascadeId);
  }

  async function ingestDroppedTextFiles(files: readonly File[]) {
    const MAX_TEXT_BYTES = 512 * 1024;
    const conversation = props.mentionConversationKey;
    const added: PastedTextCapsule[] = [];
    for (const file of files) {
      if (file.size <= 0 || file.size > MAX_TEXT_BYTES) continue;
      try {
        const text = await file.text();
        if (!text || text.slice(0, 8192).includes("\0")) continue;
        added.push({
          id: uid("file"),
          index: 0,
          label: file.name || "file.txt",
          text,
          charCount: text.length,
          lineCount: text.split(/\r?\n/).length,
        });
      } catch {
        // Ignore unreadable dropped file
      }
    }
    if (added.length > 0 && props.mentionConversationKey === conversation && editorEl?.isConnected) {
      replaceDraftSelection(added.flatMap((item, i): DraftPart[] => [
        { kind: "paste", id: item.id, text: item.label ?? `[附件 #${activePastes().length + i + 1}]` },
        { kind: "text", text: " " },
      ]), [], [], added);
    }
  }

  function handleDragEnter(event: DragEvent) {
    if (props.disabled) return;
    const types = event.dataTransfer?.types;
    if (!types) return;
    const isConv = types.includes("application/x-antigravity-conversation");
    const isProjFile = types.includes("application/x-antigravity-file");
    const isFiles = types.includes("Files");
    if (!isConv && !isProjFile && !isFiles) return;
    event.preventDefault();
    dragDepth += 1;
    setDraggingConversation(isConv);
    setDraggingProjectFile(!isConv && isProjFile);
    setDraggingFiles(!isConv && !isProjFile && isFiles);
  }

  function handleDragOver(event: DragEvent) {
    if (props.disabled) return;
    const types = event.dataTransfer?.types;
    if (!types) return;
    if (
      !types.includes("Files") &&
      !types.includes("application/x-antigravity-conversation") &&
      !types.includes("application/x-antigravity-file") &&
      !types.includes(COMPOSER_TAG_DRAG)
    ) {
      return;
    }
    event.preventDefault();
    setDragPoint({ x: event.clientX, y: event.clientY });
    if (event.dataTransfer) {
      event.dataTransfer.dropEffect = draggingTag ? "move" : "copy";
    }
  }

  function handleDragLeave(event: DragEvent) {
    if (!(event.relatedTarget instanceof Node && event.currentTarget instanceof Node && event.currentTarget.contains(event.relatedTarget))) {
      setDragPoint(undefined);
    }
    if (!draggingFiles() && !draggingConversation() && !draggingProjectFile()) return;
    event.preventDefault();
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0) {
      setDraggingFiles(false);
      setDraggingConversation(false);
      setDraggingProjectFile(false);
    }
  }

  function clearTagDrag() {
    draggingTag = undefined;
    setDragPoint(undefined);
  }

  function locateDrop(point: { x: number; y: number }) {
    const root = editorEl;
    if (!root) return;
    const bounds = root.getBoundingClientRect();
    if (point.x < bounds.left || point.x > bounds.right || point.y < bounds.top || point.y > bounds.bottom) return;
    const range = document.caretRangeFromPoint?.(point.x, point.y);
    if (!range || !root.contains(range.startContainer)) return;
    const chip = document.elementFromPoint(point.x, point.y)?.closest('[contenteditable="false"]');
    if (chip && root.contains(chip)) {
      const rect = chip.getBoundingClientRect();
      const before = point.x < rect.left + rect.width / 2;
      if (before) range.setStartBefore(chip);
      else range.setStartAfter(chip);
      range.collapse(true);
      return { offset: getEditorCaretOffset(root, false, range), x: before ? rect.left : rect.right, y: rect.top, height: rect.height };
    }
    const rect = range.getBoundingClientRect();
    return { offset: getEditorCaretOffset(root, false, range), x: rect.height ? rect.left : point.x, y: rect.height ? rect.top : point.y, height: rect.height || 18 };
  }

  const dropTarget = createMemo(() => {
    const point = props.nativeDropPoint ?? dragPoint();
    return point && locateDrop(point);
  });

  function handleDrop(event: DragEvent) {
    if (props.disabled) return;
    setDragPoint(undefined);
    const target = locateDrop({ x: event.clientX, y: event.clientY });
    const tag = event.dataTransfer?.getData(COMPOSER_TAG_DRAG);
    if (tag) {
      event.preventDefault();
      event.stopPropagation();
      if (tag === draggingTag && target && editorEl) {
        const draft = currentDraft();
        const parts = draft.ordered && moveDraftTag(draft.ordered.parts, tag, target.offset);
        if (parts) {
          editorEl.focus();
          replaceDraftSelection(parts, [], [], [], { start: 0, end: draft.rawText.length });
        }
      }
      clearTagDrag();
      return;
    }
    if (target && editorEl) {
      editorEl.focus();
      restoreEditorSelection({ start: target.offset, end: target.offset });
      syncCaret();
    }
    const rawConv = event.dataTransfer?.getData("application/x-antigravity-conversation");
    if (rawConv) {
      event.preventDefault();
      event.stopPropagation();
      dragDepth = 0;
      setDraggingFiles(false);
      setDraggingConversation(false);
      setDraggingProjectFile(false);
      try {
        const parsed = JSON.parse(rawConv) as MentionConversationItem;
        if (parsed?.cascadeId) {
          replaceDraftSelection([{ kind: "conversation", id: uid("conversation-tag"), text: formatConversationMention(parsed) }]);
          props.onSelectMentionConversation?.(parsed);
        }
      } catch {
        // Ignore malformed drag payload
      }
      return;
    }

    const rawProjFile = event.dataTransfer?.getData("application/x-antigravity-file");
    if (rawProjFile) {
      event.preventDefault();
      event.stopPropagation();
      dragDepth = 0;
      setDraggingFiles(false);
      setDraggingConversation(false);
      setDraggingProjectFile(false);
      try {
        const parsed = JSON.parse(rawProjFile) as { host?: string; project?: string; paths?: unknown[] };
        const scope = props.mentionScope;
        const parsedProjectKey = typeof parsed.project === "string" ? normalizeWorkspacePathKey(parsed.project) : "";
        const scopeMatchesProject = Boolean(
          scope &&
          parsedProjectKey &&
          (normalizeWorkspacePathKey(scope.project) === parsedProjectKey ||
            (scope.roots ?? []).some((root) => normalizeWorkspacePathKey(root) === parsedProjectKey)),
        );
        if (scope && parsed.host === scope.host && scopeMatchesProject && Array.isArray(parsed.paths)) {
          const parts = [...new Set(parsed.paths)].flatMap((path): DraftPart[] =>
            typeof path === "string" && path.trim() ? [
              { kind: "file", id: uid("file-tag"), text: formatFileCitation(path) }, { kind: "text", text: " " },
            ] : []);
          if (parts.length) {
            editorEl?.focus();
            replaceDraftSelection(parts);
          }
        }
      } catch {
        // Ignore malformed drag payload
      }
      return;
    }

    if (!draggingFiles() && !event.dataTransfer?.files?.length) return;
    const allFiles = Array.from(event.dataTransfer?.files ?? []);
    dragDepth = 0;
    setDraggingFiles(false);
    setDraggingConversation(false);
    setDraggingProjectFile(false);
    if (allFiles.length === 0) return;
    event.preventDefault();
    event.stopPropagation();
    const imgFiles = allFiles.filter((f) => f.type.startsWith("image/"));
    const otherFiles = allFiles.filter((f) => !f.type.startsWith("image/"));
    if (imgFiles.length > 0) {
      void ingestImageFiles(imgFiles);
    }
    if (otherFiles.length > 0) {
      void ingestDroppedTextFiles(otherFiles);
    }
  }

  // Long-paste capsule modal actions
  const editingPaste = createMemo(() => {
    const id = editingPasteId();
    return id ? activePastes().find((p) => p.id === id) ?? null : null;
  });

  function openPasteModal(capsule: PastedTextCapsule) {
    dismissAllHoverPreviews();
    pasteReturn = {
      scope: props.mentionConversationKey,
      selection: editorSelection(),
      trigger: document.activeElement instanceof HTMLElement ? document.activeElement : null,
    };
    setEditingPasteId(capsule.id);
    setPasteModalDraft(capsule.text);
  }

  function closePasteModal(restore = true) {
    const previous = pasteReturn;
    pasteReturn = undefined;
    setEditingPasteId(null);
    setPasteModalDraft("");
    if (!restore || !previous) return;
    queueMicrotask(() => {
      if (editingPasteId() || !editorEl?.isConnected || props.mentionConversationKey !== previous.scope) return;
      restoreOverlayFocus(editorEl);
      restoreEditorSelection(previous.selection);
      if (previous.trigger && previous.trigger !== document.body && previous.trigger.isConnected) restoreOverlayFocus(previous.trigger);
    });
  }

  function savePasteModal() {
    const id = editingPasteId();
    if (!id) return;
    const nextText = pasteModalDraft();
    if (!nextText.trim()) {
      removePaste(id);
      return;
    }
    const nextList = activePastes().map((p) =>
      p.id === id
        ? {
            ...p,
            text: nextText,
            charCount: nextText.length,
            lineCount: nextText.split(/\r?\n/).length,
          }
        : p,
    );
    rememberEdit();
    updatePastes(nextList);
    closePasteModal();
  }

  function expandPasteToTextarea(id: string) {
    const target = activePastes().find((p) => p.id === id);
    if (!target) return;
    const textToInsert = editingPasteId() === id ? pasteModalDraft() : target.text;
    closePasteModal(false);
    const selection = pasteSelection(id);
    if (selection) {
      editorEl?.focus();
      restoreEditorSelection(selection);
      replaceDraftSelection([{ kind: "text", text: textToInsert }]);
    } else {
      rememberEdit();
      const offset = lastSyncedText.length;
      editorEl?.focus();
      restoreEditorSelection({ start: offset, end: offset });
      insertPlainTextAtCaret(offset ? `\n${textToInsert}` : textToInsert);
      updatePastes(activePastes().filter((paste) => paste.id !== id));
    }
  }

  function pasteSelection(id: string): DraftSelection | undefined {
    let start = 0;
    for (const part of currentDraft().ordered?.parts ?? []) {
      const end = start + part.text.length;
      if (part.kind === "paste" && part.id === id) return { start, end };
      start = end;
    }
  }

  function removePaste(id: string) {
    if (editingPasteId() === id) closePasteModal(false);
    const selection = pasteSelection(id);
    if (selection) {
      editorEl?.focus();
      restoreEditorSelection(selection);
      replaceDraftSelection([]);
    } else {
      rememberEdit();
      updatePastes(activePastes().filter((p) => p.id !== id));
    }
  }

  createEffect(() => {
    const scope = props.mentionConversationKey;
    if (editingPasteId() && pasteReturn?.scope !== scope) closePasteModal(false);
  });

  // @ Mention & / Slash Command Autocomplete
  const effectiveSlashCommands = createMemo<readonly SlashCommandItem[]>(() =>
    props.slashCommands && props.slashCommands.length > 0
      ? props.slashCommands
      : DEFAULT_SLASH_COMMANDS,
  );

  const autocompleteState = createMemo<AutocompleteState | null>(() => {
    if (acDismissed() || props.disabled || !editorFocused()) return null;
    const text = props.value ?? "";
    const pos = Math.max(0, Math.min(caretPos(), text.length));
    const before = text.slice(0, pos);

    // Slash command at very beginning of input
    const slashMatch = before.match(/^\/([^\s]*)$/);
    if (slashMatch) {
      return {
        kind: "slash",
        query: slashMatch[1],
        replaceStart: 0,
        replaceEnd: pos,
      };
    }

    // @ mention preceded by start or whitespace (supports both files & historical conversations)
    const mentionMatch = fileMentionAtCaret(before);
    if (
      mentionMatch &&
      (props.mentionScope || (props.mentionConversations?.length ?? 0) > 0)
    ) {
      return {
        kind: "mention",
        ...mentionMatch,
        replaceEnd: pos,
      };
    }

    return null;
  });

  createEffect(on(() => props.mentionConversationKey, () => setAcDismissed(true), { defer: true }));

  const fileLookup = createFileCandidateLookup(
    () => props.fileCandidates,
    () => {
      const state = autocompleteState();
      const scope = props.mentionScope;
      if (state?.kind === "mention" && scope) {
        return { ...scope, query: state.query, consumer: props.mentionConversationKey };
      }
    },
  );

  const autocompleteOptions = createMemo<AutocompleteOption[]>(() => {
    const state = autocompleteState();
    if (!state) return [];

    if (state.kind === "slash") {
      const q = state.query.toLowerCase();
      return effectiveSlashCommands()
        .map((item) => ({
          kind: "slash" as const,
          item,
          displayName: normalizeSlashName(item.name),
        }))
        .filter((entry) => {
          if (!q) return true;
          return (
            entry.displayName.slice(1).toLowerCase().includes(q) ||
            entry.item.description.toLowerCase().includes(q)
          );
        })
        .slice(0, MAX_AUTOCOMPLETE_ITEMS);
    }

    const q = state.query.toLowerCase();
    const convs = q.includes("/") ? [] : props.mentionConversations ?? [];
    const files = fileLookup().items;
    const scored: { opt: AutocompleteOption; score: number }[] = [];

    for (let idx = 0; idx < convs.length; idx++) {
      const item = convs[idx];
      const titleLower = (item.title || "").toLowerCase();
      const projLower = (item.projectName || "").toLowerCase();
      const idLower = item.cascadeId.toLowerCase();
      let score = 0;
      if (!q) {
        score = 30 - idx * 0.05;
      } else if (titleLower.startsWith(q)) {
        score = 105 - titleLower.length * 0.01;
      } else if (titleLower.includes(q)) {
        score = 80 - titleLower.indexOf(q) * 0.1;
      } else if (projLower.includes(q) || idLower.startsWith(q)) {
        score = 55;
      } else {
        continue;
      }
      scored.push({
        score,
        opt: { kind: "conversation", item },
      });
    }

    for (const [index, file] of files.slice(0, MAX_AUTOCOMPLETE_ITEMS).entries()) {
      const displayTarget = file.relativePath !== undefined ? file.relativePath : file.path;
      const slashIdx = displayTarget.lastIndexOf("/");
      const baseName = displayTarget ? displayTarget.slice(slashIdx + 1) : (file.rootLabel ?? file.path);
      const dirName = displayTarget
        ? slashIdx >= 0
          ? displayTarget.slice(0, slashIdx)
          : ""
        : (file.rootPath ?? "");
      scored.push({
        score: (q ? 79 : 20) - index,
        opt: {
          kind: "mention",
          path: file.path,
          isDir: file.directory,
          baseName,
          dirName,
          rootLabel: file.rootLabel,
        },
      });
    }
    return shortlistMentions(scored, MAX_AUTOCOMPLETE_ITEMS);
  });

  const autocompleteVisible = createMemo(
    () => Boolean(autocompleteState()) && autocompleteOptions().length > 0,
  );
  const autocompleteMenuOpen = () =>
    autocompleteVisible() || (autocompleteState()?.kind === "mention" && !!props.mentionScope);
  createEffect(() => {
    const state = autocompleteState();
    const active = acIndex();
    if (!state || !autocompleteMenuOpen()) return;
    let observed: HTMLElement | undefined;
    const align = () => {
      const popup = autocompleteEl;
      const input = editorEl;
      const parent = popup?.offsetParent;
      if (!popup?.isConnected || !input || !(parent instanceof HTMLElement)) return;
      if (observed !== parent) {
        if (observed) observer.unobserve(observed);
        observer.observe(parent);
        observed = parent;
      }
      const caret = editorRangeAtOffset(input, state.replaceStart).getBoundingClientRect();
      const bounds = parent.getBoundingClientRect();
      const anchor = caret.height > 0 ? caret.left : input.getBoundingClientRect().left;
      const right = Math.min(bounds.right, window.innerWidth) - popup.offsetWidth - 4;
      popup.style.left = `${Math.max(4, Math.min(anchor, right) - bounds.left)}px`;
      const list = popup.querySelector<HTMLElement>(".chat-composer-ac-list");
      const item = list?.querySelectorAll<HTMLElement>('[role="option"]')[active];
      if (list && item) {
        const viewport = list.getBoundingClientRect();
        const row = item.getBoundingClientRect();
        if (row.top < viewport.top) list.scrollTop -= viewport.top - row.top;
        else if (row.bottom > viewport.bottom) list.scrollTop += row.bottom - viewport.bottom;
      }
    };
    const frame = requestAnimationFrame(align);
    const observer = new ResizeObserver(align);
    onCleanup(() => {
      cancelAnimationFrame(frame);
      observer.disconnect();
    });
  });

  function refreshMentionFiles() {
    const scope = props.mentionScope;
    if (scope) props.fileCandidates?.invalidate(scope);
  }

  createEffect(() => {
    const len = autocompleteOptions().length;
    if (len === 0) {
      setAcIndex(0);
    } else if (acIndex() >= len) {
      setAcIndex(0);
    }
  });

  function replaceAutocompleteToken(state: AutocompleteState, insertion: DraftPart[], dismiss: boolean) {
    editorEl?.focus();
    restoreEditorSelection({ start: state.replaceStart, end: state.replaceEnd });
    replaceDraftSelection(insertion);
    setAcIndex(0);
    setAcDismissed(dismiss);
  }

  function applyAutocompleteOption(option: AutocompleteOption, enterDirectory = false) {
    const state = autocompleteState();
    if (!state) return;
    if (option.kind === "mention" && fileLookup().retained) return;

    if (enterDirectory && option.kind === "mention" && option.isDir) {
      replaceAutocompleteToken(state, [{ kind: "text", text: fileMentionFolder(option.path) }], false);
      return;
    }

    const insertion =
      option.kind === "slash"
        ? `${option.displayName} `
        : option.kind === "conversation"
          ? formatConversationMention(option.item)
          : option.isDir
            ? `@"${option.path}/" `
            : `${formatFileCitation(option.path)} `;
    const kind = option.kind === "slash" ? "command" : option.kind === "conversation" ? "conversation" : "file";
    const text = insertion.trimEnd();
    replaceAutocompleteToken(state, [{ kind, id: uid(kind), text }, { kind: "text", text: insertion.slice(text.length) }], true);

    if (option.kind === "slash") {
      props.onSelectSlashCommand?.(option.item);
    } else if (option.kind === "conversation") {
      props.onSelectMentionConversation?.(option.item);
    } else {
      props.onSelectMentionFile?.(option.path);
    }
  }

  function syncCaret() {
    if (!editorEl) return;
    saveCurrentSelection();
    setCaretPos(getEditorCaretOffset(editorEl));
    const selection = editorSelection();
    if (lastOrdered && (lastOrdered.selection.start !== selection.start || lastOrdered.selection.end !== selection.end)) {
      lastOrdered = { ...lastOrdered, selection };
      props.onOrderedChange?.(lastOrdered);
    }
  }

  // Grouped Model Dropdown positioning, keyboard navigation & outside-click
  function updateModelMenuPosition(): boolean {
    if (!modelTriggerRef || typeof window === "undefined") return false;
    const rect = modelTriggerRef.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) return false;
    if (rect.bottom < 0 || rect.top > window.innerHeight) return false;

    const pad = 8;
    const gap = 5;
    const spaceAbove = rect.top - pad - gap;
    const spaceBelow = window.innerHeight - rect.bottom - pad - gap;
    const direction: "up" | "down" = spaceAbove < 180 && spaceBelow > spaceAbove ? "down" : "up";
    const availableHeight = direction === "up" ? spaceAbove : spaceBelow;
    const maxHeight = Math.max(140, Math.min(340, Math.floor(availableHeight)));
    const maxWidth = Math.max(220, Math.min(340, window.innerWidth - pad * 2));
    const minWidth = Math.min(maxWidth, Math.max(Math.ceil(rect.width), 248));
    const left = Math.max(
      pad,
      Math.min(Math.round(rect.left), Math.round(window.innerWidth - pad - minWidth)),
    );

    setModelMenuPos({
      left,
      top: direction === "down" ? Math.round(rect.bottom + gap) : undefined,
      bottom: direction === "up" ? Math.round(window.innerHeight - rect.top + gap) : undefined,
      minWidth,
      maxWidth,
      maxHeight,
      direction,
    });
    return true;
  }

  function scrollModelOptionIntoView(index: number) {
    if (!modelPopoverRef || index < 0) return;
    const el = modelPopoverRef.querySelector<HTMLElement>(`[data-model-option-index="${index}"]`);
    el?.scrollIntoView({ block: "nearest" });
  }

  function openModelMenu(initialIndex?: number) {
    if (props.models.length === 0) return;
    setPowerOpen(false);
    setApprovalMenuOpen(false);
    if (!updateModelMenuPosition()) return;
    const list = orderedModelGroups();
    const fallbackIndex = activeModelFlatIndex() >= 0 ? activeModelFlatIndex() : list.length > 0 ? 0 : -1;
    const targetIndex = initialIndex !== undefined ? initialIndex : fallbackIndex;
    setModelActiveIndex(targetIndex);
    setModelMenuOpen(true);
    requestAnimationFrame(() => {
      updateModelMenuPosition();
      scrollModelOptionIntoView(targetIndex);
    });
  }

  function closeModelMenu(restoreFocus = false) {
    if (!modelMenuOpen()) return;
    setModelMenuOpen(false);
    setModelActiveIndex(-1);
    if (restoreFocus) {
      modelTriggerRef?.focus();
    }
  }

  function commitModelIndex(index: number) {
    const group = orderedModelGroups()[index];
    if (!group) return;
    selectBaseModelGroup(group);
    closeModelMenu(true);
  }

  function moveModelHighlight(delta: 1 | -1) {
    const len = orderedModelGroups().length;
    if (len === 0) return;
    const current = modelActiveIndex();
    const next = current < 0 ? (delta > 0 ? 0 : len - 1) : (current + delta + len) % len;
    setModelActiveIndex(next);
    scrollModelOptionIntoView(next);
  }

  function handleModelTriggerKeyDown(event: KeyboardEvent) {
    if (props.models.length === 0 || isCompositionKey(event, isComposing)) return;
    switch (event.key) {
      case "ArrowDown": {
        event.preventDefault();
        if (!modelMenuOpen()) {
          openModelMenu(activeModelFlatIndex() >= 0 ? activeModelFlatIndex() : 0);
        } else {
          moveModelHighlight(1);
        }
        break;
      }
      case "ArrowUp": {
        event.preventDefault();
        if (!modelMenuOpen()) {
          openModelMenu(
            activeModelFlatIndex() >= 0
              ? activeModelFlatIndex()
              : Math.max(0, orderedModelGroups().length - 1),
          );
        } else {
          moveModelHighlight(-1);
        }
        break;
      }
      case "Home": {
        if (modelMenuOpen() && orderedModelGroups().length > 0) {
          event.preventDefault();
          setModelActiveIndex(0);
          scrollModelOptionIntoView(0);
        }
        break;
      }
      case "End": {
        if (modelMenuOpen() && orderedModelGroups().length > 0) {
          event.preventDefault();
          const last = orderedModelGroups().length - 1;
          setModelActiveIndex(last);
          scrollModelOptionIntoView(last);
        }
        break;
      }
      case "Enter":
      case " ": {
        event.preventDefault();
        if (!modelMenuOpen()) {
          openModelMenu();
        } else {
          const idx = modelActiveIndex();
          if (idx >= 0 && idx < orderedModelGroups().length) {
            commitModelIndex(idx);
          } else {
            closeModelMenu(true);
          }
        }
        break;
      }
      case "Escape": {
        if (modelMenuOpen()) {
          event.preventDefault();
          event.stopPropagation();
          closeModelMenu(true);
        }
        break;
      }
      case "Tab": {
        if (modelMenuOpen()) {
          closeModelMenu(false);
        }
        break;
      }
    }
  }

  createEffect(() => {
    if (props.models.length === 0 && modelMenuOpen()) {
      closeModelMenu(false);
    }
  });

  createEffect(() => {
    const len = orderedModelGroups().length;
    const idx = modelActiveIndex();
    if (modelMenuOpen() && idx >= len) {
      setModelActiveIndex(len > 0 ? len - 1 : -1);
    }
  });

  createEffect(() => {
    if (!modelMenuOpen() || typeof window === "undefined") return;
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (!target) return;
      if (modelRootRef?.contains(target) || modelPopoverRef?.contains(target)) return;
      closeModelMenu(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (isCompositionKey(e, isComposing)) return;
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        closeModelMenu(true);
      }
    };
    const onResize = () => {
      if (!updateModelMenuPosition()) closeModelMenu(false);
    };
    const onScroll = (e: Event) => {
      const target = e.target as Node | null;
      if (target && modelPopoverRef?.contains(target)) return;
      if (!updateModelMenuPosition()) closeModelMenu(false);
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("resize", onResize);
    window.addEventListener("scroll", onScroll, true);
    onCleanup(() => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("resize", onResize);
      window.removeEventListener("scroll", onScroll, true);
    });
  });

  // PowerSlider Popover positioning & outside click handling
  function updatePowerPosition() {
    if (!powerTriggerRef || typeof window === "undefined") return;
    const rect = powerTriggerRef.getBoundingClientRect();
    const popWidth = 264;
    const left = Math.max(
      10,
      Math.min(rect.left, window.innerWidth - popWidth - 10),
    );
    const bottom = Math.max(10, window.innerHeight - rect.top + 8);
    setPowerPos({ left: Math.round(left), bottom: Math.round(bottom) });
  }

  function togglePowerPopover() {
    if (powerOpen()) {
      setPowerOpen(false);
      return;
    }
    closeModelMenu(false);
    setApprovalMenuOpen(false);
    updatePowerPosition();
    setPowerOpen(true);
  }

  // Per-conversation approval policy popover positioning, keyboard navigation & outside-click
  function updateApprovalMenuPosition(): boolean {
    if (!approvalTriggerRef || typeof window === "undefined") return false;
    const rect = approvalTriggerRef.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) return false;
    if (rect.bottom < 0 || rect.top > window.innerHeight) return false;

    const pad = 8;
    const gap = 6;
    const width = Math.min(296, window.innerWidth - pad * 2);
    const spaceAbove = rect.top - pad - gap;
    const spaceBelow = window.innerHeight - rect.bottom - pad - gap;
    const direction: "up" | "down" = spaceAbove < 210 && spaceBelow > spaceAbove ? "down" : "up";
    const left = Math.max(
      pad,
      Math.min(Math.round(rect.left), Math.round(window.innerWidth - pad - width)),
    );
    setApprovalMenuPos({
      left,
      top: direction === "down" ? Math.round(rect.bottom + gap) : undefined,
      bottom: direction === "up" ? Math.round(window.innerHeight - rect.top + gap) : undefined,
      width,
      direction,
    });
    return true;
  }

  function openApprovalMenu(initialIndex?: number) {
    if (!showApprovalControl() || props.disabled) return;
    closeModelMenu(false);
    setPowerOpen(false);
    if (!updateApprovalMenuPosition()) return;
    setApprovalActiveIndex(initialIndex ?? selectedApprovalOptionIndex());
    setApprovalMenuOpen(true);
    approvalTriggerRef?.focus();
    cancelApprovalPosFrame();
    approvalPosFrame = requestAnimationFrame(() => {
      approvalPosFrame = undefined;
      if (approvalMenuOpen()) updateApprovalMenuPosition();
    });
  }

  function closeApprovalMenu(restoreFocus = false) {
    cancelApprovalPosFrame();
    if (!approvalMenuOpen()) return;
    setApprovalMenuOpen(false);
    if (restoreFocus) {
      approvalTriggerRef?.focus();
    }
  }

  function commitApprovalOption(index: number) {
    const option = approvalOptions()[index];
    if (!option) return;
    props.onSelectApprovalPolicy?.(option.value);
    closeApprovalMenu(true);
  }

  function handleApprovalTriggerKeyDown(event: KeyboardEvent) {
    if (!showApprovalControl() || props.disabled || isCompositionKey(event, isComposing)) return;
    if (approvalMenuOpen()) return;
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    switch (event.key) {
      case "ArrowDown":
      case "ArrowUp":
      case "Enter":
      case " ": {
        event.preventDefault();
        openApprovalMenu(selectedApprovalOptionIndex());
        break;
      }
    }
  }

  createEffect(() => {
    if ((props.disabled || !showApprovalControl()) && approvalMenuOpen()) {
      closeApprovalMenu(false);
    }
  });

  createEffect(
    on(
      () => props.mentionConversationKey,
      () => {
        if (approvalMenuOpen()) closeApprovalMenu(false);
      },
      { defer: true },
    ),
  );

  createEffect(() => {
    if (!approvalMenuOpen() || typeof window === "undefined") return;
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (!target) return;
      if (approvalTriggerRef?.contains(target) || approvalPopoverRef?.contains(target)) return;
      closeApprovalMenu(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (isCompositionKey(e, isComposing)) return;
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        closeApprovalMenu(true);
        return;
      }
      if (e.key === "Tab") {
        closeApprovalMenu(false);
        return;
      }
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      const count = approvalOptions().length;
      if (count === 0) return;
      switch (e.key) {
        case "ArrowDown": {
          e.preventDefault();
          e.stopPropagation();
          setApprovalActiveIndex((i) => (i + 1) % count);
          break;
        }
        case "ArrowUp": {
          e.preventDefault();
          e.stopPropagation();
          setApprovalActiveIndex((i) => (i - 1 + count) % count);
          break;
        }
        case "Home": {
          e.preventDefault();
          e.stopPropagation();
          setApprovalActiveIndex(0);
          break;
        }
        case "End": {
          e.preventDefault();
          e.stopPropagation();
          setApprovalActiveIndex(count - 1);
          break;
        }
        case "Enter":
        case " ": {
          e.preventDefault();
          e.stopPropagation();
          commitApprovalOption(approvalActiveIndex());
          break;
        }
      }
    };
    const onResize = () => {
      if (!updateApprovalMenuPosition()) closeApprovalMenu(false);
    };
    const onScroll = (e: Event) => {
      const target = e.target as Node | null;
      if (target && approvalPopoverRef?.contains(target)) return;
      if (!updateApprovalMenuPosition()) closeApprovalMenu(false);
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("resize", onResize);
    window.addEventListener("scroll", onScroll, true);
    onCleanup(() => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("resize", onResize);
      window.removeEventListener("scroll", onScroll, true);
    });
  });

  createEffect(() => {
    if (!powerOpen() || typeof window === "undefined") return;
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (!target) return;
      if (powerTriggerRef?.contains(target) || powerPopoverRef?.contains(target)) return;
      setPowerOpen(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (isCompositionKey(e, isComposing)) return;
      if (e.key === "Escape") {
        e.preventDefault();
        setPowerOpen(false);
        powerTriggerRef?.focus();
      }
    };
    const onResize = () => updatePowerPosition();
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("resize", onResize);
    onCleanup(() => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("resize", onResize);
    });
  });

  // Send & Queue actions
  function enqueueCurrentDraft() {
    if (props.submissionBlocked || !canQueueNow()) return;
    dismissAllHoverPreviews();
    const draft = currentDraft();
    const finalText = composeFinalText(draft.rawText, draft.pastedBlocks, draft.quotes, draft.ordered).trim();
    const imgs = [...activeImages()];
    if (!finalText && imgs.length === 0) return;

    const item: QueuedMessage = {
      id: uid("queue"),
      text: finalText,
      images: imgs.length > 0 ? imgs : undefined,
      draft: snapshotComposerDraft("queued", draft),
      createdAt: Date.now(),
    };

    if (props.queuedMessages === undefined) {
      setLocalQueue((prev) => [...prev, item]);
    }
    props.onEnqueueMessage?.(item);
    applyDraft({ rawText: "", images: [], quotes: [], pastedBlocks: [] });
    setAcDismissed(false);
  }

  function performSend() {
    if (props.submissionBlocked || props.disabled || isComposing) return;
    if (props.pending) {
      if (canQueueNow()) historyCursors.delete(props.mentionConversationKey ?? "");
      enqueueCurrentDraft();
      return;
    }
    if (!effectiveCanSend()) return;
    dismissAllHoverPreviews();
    historyCursors.delete(props.mentionConversationKey ?? "");

    const { rawText, ordered } = currentDraft();
    const pastes = [...activePastes()];
    const images = [...activeImages()];
    const quotes = [...activeQuotes()];
    const mergedText = composeFinalText(rawText, pastes, quotes, ordered);

    if (props.onSendPayload) {
      props.onSendPayload({
        text: mergedText,
        rawText,
        ordered,
        images,
        quotes,
        pastedBlocks: pastes,
        effort: effectiveEffort(),
      });
      if (props.images === undefined && images.length > 0) setLocalImages([]);
      if (props.quotes === undefined && quotes.length > 0) setLocalQuotes([]);
      if (props.pastedBlocks === undefined && pastes.length > 0) setLocalPastes([]);
      return;
    }

    if (pastes.length > 0 || quotes.length > 0) {
      props.onInput(mergedText);
      if (pastes.length > 0) updatePastes([]);
      if (quotes.length > 0) updateQuotes([]);
    }
    props.onSend();
    if (props.images === undefined && images.length > 0) {
      setLocalImages([]);
    }
  }

  function handleSubmit(event: SubmitEvent) {
    event.preventDefault();
    performSend();
  }

  function browsePromptHistory(event: KeyboardEvent) {
    if (!editorEl || props.disabled || !props.sentPrompts?.length || autocompleteMenuOpen() ||
        event.shiftKey || event.ctrlKey || event.metaKey || event.altKey ||
        (event.key !== "ArrowUp" && event.key !== "ArrowDown")) return;
    const selection = window.getSelection();
    if (!selection?.isCollapsed || !selection.focusNode || !editorEl.contains(selection.focusNode)) return;
    const direction = event.key === "ArrowUp" ? -1 : 1;
    const offset = getEditorCaretOffset(editorEl);
    const boundary = direction === -1 ? 0 : lastSyncedText.length;
    if (offset !== boundary) return;
    const key = props.mentionConversationKey ?? "";
    const move = moveComposerHistory(props.sentPrompts, historyCursors.get(key),
      snapshotComposerDraft("history", currentDraft()), direction);
    if (!move) return;
    event.preventDefault();
    if (move.cursor) historyCursors.set(key, move.cursor);
    else historyCursors.delete(key);
    const { draft } = move;
    const restoredOffset = direction === -1 ? 0 : draft.rawText.length;
    applyDraft(draft, move.cursor ? { start: restoredOffset, end: restoredOffset } : draft.ordered?.selection);
  }

  function handleKeyDown(event: KeyboardEvent) {
    if (event.target instanceof Element && event.target.closest("button, a[href], input, textarea, select")) return;
    if (isCompositionKey(event, isComposing)) {
      event.stopPropagation();
      return;
    }
    bypassPasteFold = matchesShortcutCombo(event, "Mod+Shift+V");
    if (matchesShortcutCombo(event, "Mod+Z")) {
      event.preventDefault();
      revisitEdit(false);
      return;
    }
    if (matchesShortcutCombo(event, "Mod+Shift+Z") || matchesShortcutCombo(event, "Mod+Y")) {
      event.preventDefault();
      revisitEdit(true);
      return;
    }

    if (autocompleteMenuOpen() && event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      setAcDismissed(true);
      return;
    }
    if (event.key === "Escape" && props.onCancelEdit) {
      event.preventDefault();
      event.stopPropagation();
      props.onCancelEdit();
      return;
    }
    if (autocompleteState()?.kind === "mention" && props.mentionScope && matchesShortcutCombo(event, "Mod+R")) {
      event.preventDefault();
      event.stopPropagation();
      refreshMentionFiles();
      return;
    }
    if (autocompleteVisible()) {
      const opts = autocompleteOptions();
      if (event.key === "ArrowDown") {
        event.preventDefault();
        setAcIndex((prev) => (prev + 1) % opts.length);
        return;
      }
      if (event.key === "ArrowUp") {
        event.preventDefault();
        setAcIndex((prev) => (prev - 1 + opts.length) % opts.length);
        return;
      }
    }
    if (autocompleteMenuOpen()) {
      const chosen = autocompleteOptions()[acIndex()];
      const lookup = autocompleteState()?.kind === "mention" ? fileLookup() : undefined;
      const confirmation = autocompleteConfirmation(event, chosen?.kind, lookup, props.sendShortcut);
      if (confirmation) {
        event.preventDefault();
        event.stopPropagation();
        if (confirmation === "accept" && chosen) applyAutocompleteOption(chosen, event.key === "Tab");
        return;
      }
    }

    if (!props.disabled && !props.pending && event.key === "Tab" && !event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey &&
        props.onSelectReplySuggestion && isDraftEmpty()) {
      const first = props.replySuggestions?.[0];
      if (first) {
        event.preventDefault();
        props.onSelectReplySuggestion(first, "fill");
        return;
      }
    }

    browsePromptHistory(event);
    if (event.defaultPrevented) return;

    const isInlineAtomChip = (node: Node | null | undefined): node is HTMLElement =>
      node instanceof HTMLElement &&
      Boolean(
        node.dataset.inlineImgId ||
          node.dataset.inlineQuoteId ||
          node.dataset.inlineFileCitation ||
          node.dataset.inlineSlashCommand || node.dataset.inlineToken,
      );

    if ((event.key === "Backspace" || event.key === "Delete") && editorEl) {
      const sel = window.getSelection();
      if (sel && sel.rangeCount > 0 && sel.isCollapsed) {
        const range = sel.getRangeAt(0);
        let targetChip: HTMLElement | null = null;
        if (range.startContainer === editorEl) {
          const idx = event.key === "Backspace" ? range.startOffset - 1 : range.startOffset;
          const candidate = editorEl.childNodes[idx];
          if (isInlineAtomChip(candidate)) {
            targetChip = candidate;
          }
        } else if (range.startContainer.nodeType === Node.TEXT_NODE) {
          const textNode = range.startContainer;
          if (event.key === "Backspace" && range.startOffset === 0) {
            const prev = textNode.previousSibling;
            if (isInlineAtomChip(prev)) {
              targetChip = prev;
            }
          } else if (
            event.key === "Delete" &&
            range.startOffset === (textNode.textContent?.length ?? 0)
          ) {
            const next = textNode.nextSibling;
            if (isInlineAtomChip(next)) {
              targetChip = next;
            }
          }
        }
        if (targetChip) {
          event.preventDefault();
          rememberEdit();
          targetChip.remove();
          syncFromEditor();
          return;
        }
      }
    }

    if (event.key === "Enter") {
      event.preventDefault();
      if (composerEnterSends(event, props.sendShortcut)) {
        performSend();
      } else {
        rememberEdit();
        insertPlainTextAtCaret("\n");
      }
    }
  }

  // Queue item drag-to-reorder & inline edit
  function handleQueueDrop(targetIdx: number) {
    const fromIdx = dragQueueIndex();
    setDragQueueIndex(null);
    setDragOverQueueIndex(null);
    if (fromIdx === null || fromIdx === targetIdx) return;
    const list = [...activeQueue()];
    if (fromIdx < 0 || fromIdx >= list.length || targetIdx < 0 || targetIdx >= list.length) return;
    const [moved] = list.splice(fromIdx, 1);
    list.splice(targetIdx, 0, moved);
    updateQueue(list);
  }

  function startEditQueueItem(item: QueuedMessage) {
    if (queueEdit() || !activeQueue().some((it) => it.id === item.id)) return;
    const handle = props.onBeginQueueEdit?.(item.id);
    if (props.queuedMessages !== undefined && !handle) return;
    queueHover.clear();
    setQueueEdit({
      id: item.id,
      scope: props.mentionConversationKey,
      draft: snapshotComposerDraft(item.id, queuedComposerDraft(item)),
      handle,
    });
  }

  const queueEditScope = (edit: QueueEdit) => edit.handle?.scope ? edit.handle.scope() : edit.scope;

  function closeQueueEdit(edit: QueueEdit, restoreFocus = false) {
    if (queueEdit() !== edit) return;
    const scope = queueEditScope(edit);
    batch(() => {
      setQueueEdit(undefined);
      edit.handle?.close();
    });
    if (restoreFocus) queueMicrotask(() => {
      if (queueEdit() || props.mentionConversationKey !== scope) return;
      const trigger = Array.from(queueListEl?.querySelectorAll<HTMLButtonElement>("[data-edit-queued-id]") ?? [])
        .find((button) => button.dataset.editQueuedId === edit.id);
      restoreOverlayFocus(trigger ?? editorEl);
    });
  }

  function commitEditQueueItem(edit: QueueEdit, payload: ComposerSendPayload) {
    if (queueEdit() !== edit || (!payload.text.trim() && !payload.images.length)) return;
    if (queueEditScope(edit) !== props.mentionConversationKey) {
      closeQueueEdit(edit);
      return;
    }
    batch(() => {
      if (edit.handle) edit.handle.save(payload);
      else setLocalQueue((prev) => prev.map((item) => item.id === edit.id ? updateQueuedDraft(item, payload) : item));
      closeQueueEdit(edit, true);
    });
  }

  createEffect(() => {
    const edit = queueEdit();
    if (edit && (queueEditScope(edit) !== props.mentionConversationKey || !activeQueue().some((item) => item.id === edit.id))) {
      closeQueueEdit(edit);
    }
  });
  onCleanup(() => queueEdit()?.handle?.close());

  function removeQueueItem(id: string) {
    batch(() => {
      if (props.queuedMessages === undefined) {
        setLocalQueue((prev) => prev.filter((it) => it.id !== id));
      }
      props.onRemoveQueuedMessage?.(id);
      const edit = queueEdit();
      if (edit?.id === id) closeQueueEdit(edit);
    });
  }

  const isDraftEmpty = () =>
    !props.value && !activeImages().length && !activeQuotes().length && !activePastes().length;

  function restoreQueueItem(item: QueuedMessage) {
    if (!isDraftEmpty() || isComposing) return;
    queueHover.clear();
    editorEl?.focus();
    applyDraft(queuedComposerDraft(item));
    removeQueueItem(item.id);
    editorEl?.focus();
  }

  function clearAllQueue() {
    queueHover.clear();
    batch(() => {
      if (props.queuedMessages === undefined) setLocalQueue([]);
      props.onClearQueue?.();
      const edit = queueEdit();
      if (edit) closeQueueEdit(edit);
    });
  }

  // Status Pill derived computations
  const stallInfo = createMemo<ComposerStallHint | null>(() => {
    const raw = props.stallHint;
    if (!raw) return null;
    if (typeof raw === "string") {
      return { message: raw, diagnosticsText: raw };
    }
    return raw;
  });

  async function handleCopyStall() {
    const info = stallInfo();
    if (!info) return;
    const diag =
      info.diagnosticsText ||
      [
        copy.diagnosticStatus(info.message ?? copy.slowResponse),
        info.elapsedSeconds !== undefined ? copy.diagnosticElapsed(info.elapsedSeconds) : "",
        props.selectedModel ? copy.diagnosticModel(props.selectedModel) : "",
        props.hostLabel ? copy.diagnosticHost(props.hostLabel) : "",
      ]
        .filter(Boolean)
        .join("\n");
    const ok = await copyText(diag);
    if (ok) {
      setStallCopied(true);
      if (stallCopyTimer !== undefined) clearTimeout(stallCopyTimer);
      stallCopyTimer = setTimeout(() => setStallCopied(false), 1800);
    }
    props.onCopyStallDiagnostics?.(diag);
  }

  const contextUsagePct = createMemo(() => {
    const ctx = props.contextStatus;
    if (!ctx || !ctx.limitTokens) return 0;
    return clampPct((ctx.usedTokens / ctx.limitTokens) * 100);
  });

  const cacheWindowSec = createMemo(() => {
    const winMs = props.cacheStatus?.windowMs;
    if (typeof winMs === "number" && Number.isFinite(winMs) && winMs > 0) {
      return Math.max(30, Math.round(winMs / 1000));
    }
    return 300;
  });

  const cacheRemainingSec = createMemo(() => {
    const exp = props.cacheStatus?.expiresAtMs;
    if (!exp) return 0;
    return Math.max(0, Math.ceil((exp - nowMs()) / 1000));
  });

  const cacheRemainingPct = createMemo(() => {
    const win = cacheWindowSec();
    if (win <= 0) return 0;
    return Math.max(0, Math.min(100, Math.round((cacheRemainingSec() / win) * 100)));
  });

  const cacheTone = createMemo<"hot" | "cooling" | "cold">(() => {
    const sec = cacheRemainingSec();
    if (sec > 90) return "hot";
    if (sec > 0) return "cooling";
    return "cold";
  });

  const hasTelemetryPills = createMemo(() =>
    Boolean(
      props.gitStatus ||
        props.quotaStatus ||
        props.contextStatus ||
        props.cacheStatus ||
        props.lsMemoryStatus,
    ),
  );

  const showEffortControl = createMemo(
    () =>
      props.showEffortPicker !== false &&
      (activeModelGroup()?.supportedEfforts.length ?? 0) >= 2,
  );

  createEffect(() => {
    if (!showEffortControl() && powerOpen()) {
      setPowerOpen(false);
    }
  });

  return (
    <div class="chat-composer-shell">
      {/* Stall hint banner */}
      <Show when={stallInfo()}>
        {(info) => (
          <div class="chat-composer-stall-banner" role="status">
            <div class="chat-composer-stall-main">
              <AlertTriangle size={14} class="chat-composer-stall-icon" />
              <span class="chat-composer-stall-text">
                {info().message ??
                  copy.slowResponseMinutes(Math.max(1, Math.round((info().elapsedSeconds ?? 300) / 60)))}
              </span>
            </div>
            <button
              type="button"
              class="chat-composer-stall-btn"
              classList={{ "is-copied": stallCopied() }}
              onClick={() => void handleCopyStall()}
            >
              <Show when={stallCopied()} fallback={<Copy size={12} />}>
                <Check size={12} />
              </Show>
              <span>{stallCopied() ? commonText.copied : copy.copyDiagnostic}</span>
            </button>
          </div>
        )}
      </Show>

      <Show when={props.failedDrafts?.length}>
        <div class="chat-composer-queue" role="group" aria-label={copy.failedDraftTitle}>
          <div class="chat-composer-queue-header" role="status">
            <span class="chat-composer-queue-title">
              <AlertTriangle size={12} aria-hidden="true" />
              {copy.failedDraftTitle}
            </span>
            <span>{isDraftEmpty() ? copy.failedDraftHint : copy.failedDraftOccupied}</span>
          </div>
          <div class="chat-composer-queue-list">
            <For each={props.failedDrafts}>
              {(draft, index) => (
                <div class="chat-composer-queue-item">
                  <div class="chat-composer-queue-content">
                    <span class="chat-composer-queue-text">
                      {draft.rawText.trim() || draft.quotes[0]?.text || draft.pastedBlocks[0]?.text || copy.imagesOnly}
                    </span>
                  </div>
                  <button
                    type="button"
                    class="chat-composer-queue-icon-btn"
                    disabled={!isDraftEmpty()}
                    title={copy.restoreFailedDraft}
                    aria-label={copy.restoreFailedDraftAt(index() + 1)}
                    onClick={() => {
                      if (!isComposing) props.onRestoreFailedDraft?.(draft.id);
                    }}
                  >
                    <Pencil size={12} />
                  </button>
                  <button
                    type="button"
                    class="chat-composer-queue-icon-btn"
                    title={copy.dismissFailedDraft}
                    aria-label={copy.dismissFailedDraftAt(index() + 1)}
                    onClick={() => props.onDismissFailedDraft?.(draft.id)}
                  >
                    <X size={12} />
                  </button>
                </div>
              )}
            </For>
          </div>
        </div>
      </Show>

      {/* Send queue strip */}
      <Show when={activeQueue().length > 0}>
        <div class="chat-composer-queue" aria-label={copy.queueLabel}>
          <div class="chat-composer-queue-header">
            <span class="chat-composer-queue-title">
              <ListPlus size={12} />
              <span>{copy.queueTitleStart}{activeQueue().length})</span>
            </span>
            <span class="chat-composer-queue-hint">
              {activeQueue().some((item) => item.dispatchFailed) ? copy.queueFailedHint : copy.queueHint}
            </span>
            <button
              type="button"
              class="chat-composer-queue-clear"
              onClick={clearAllQueue}
              title={copy.clearQueue}
            >
              {copy.clear}
            </button>
          </div>
          <div class="chat-composer-queue-list" ref={queueListEl}>
            <For each={activeQueue()}>
              {(item, idx) => {
                const isEditing = () => queueEdit()?.id === item.id;
                const queueSlash = () => parseLeadingSlashCommand(item.text ?? "");
                const queueDisplayRest = () => {
                  const cmd = queueSlash();
                  if (cmd) return cmd.rest.replace(/\s+/g, " ").trim();
                  return item.text ? item.text.replace(/\s+/g, " ").trim() : copy.imagesOnly;
                };
                return (
                  <div
                    class="chat-composer-queue-item"
                    classList={{
                      "is-editing": isEditing(),
                      "is-dragging": dragQueueIndex() === idx(),
                      "is-drag-over":
                        dragOverQueueIndex() === idx() && dragQueueIndex() !== idx(),
                    }}
                    draggable={!isEditing()}
                    onDragStart={(e) => {
                      queueHover.clear();
                      setDragQueueIndex(idx());
                      if (e.dataTransfer) {
                        e.dataTransfer.effectAllowed = "move";
                        e.dataTransfer.setData("text/plain", item.id);
                      }
                    }}
                    onDragOver={(e) => {
                      if (dragQueueIndex() === null) return;
                      e.preventDefault();
                      setDragOverQueueIndex(idx());
                    }}
                    onDragLeave={() => {
                      if (dragOverQueueIndex() === idx()) setDragOverQueueIndex(null);
                    }}
                    onDrop={(e) => {
                      e.preventDefault();
                      handleQueueDrop(idx());
                    }}
                    onDragEnd={() => {
                      setDragQueueIndex(null);
                      setDragOverQueueIndex(null);
                    }}
                  >
                    <span class="chat-composer-queue-grip" title={copy.reorderQueue}>
                      <GripVertical size={12} />
                    </span>
                    <span class="chat-composer-queue-idx">#{idx() + 1}</span>
                    <div class="chat-composer-queue-content">
                      <Show when={queueSlash()}>
                        {(cmd) => (
                          <span
                            class="chat-composer-queue-slash-chip"
                            title={
                              lookupSlashCommandDescription(cmd().token, effectiveSlashCommands())
                                ? `${cmd().token} - ${lookupSlashCommandDescription(cmd().token, effectiveSlashCommands())}`
                                : cmd().token
                            }
                          >
                            <span class="chat-composer-queue-slash-prefix" aria-hidden="true">/</span>
                            <span>{cmd().name}</span>
                          </span>
                        )}
                      </Show>
                      <Show when={queueDisplayRest()}>
                        <span
                          class="chat-composer-queue-text"
                          onMouseEnter={(e) => {
                            if (props.disabled || isEditing()) return;
                            const raw = item.text ?? "";
                            if (!raw) return;
                            const el = e.currentTarget;
                            if (!el.isConnected) return;
                            const truncated = raw.includes("\n") || el.scrollWidth > el.clientWidth + 1;
                            if (!truncated) return;
                            dismissInlineHoverPreviews();
                            const rect = el.getBoundingClientRect();
                            queueHover.show({
                              id: item.id,
                              index: idx() + 1,
                              text: raw,
                              imageCount: item.images?.length ?? 0,
                              left: Math.max(12, Math.min(rect.left, window.innerWidth - 420)),
                              top: Math.max(12, rect.top - 8),
                              anchor: el,
                            });
                          }}
                          onMouseLeave={() => queueHover.hide((cur) => cur.id === item.id)}
                        >
                          {queueDisplayRest()}
                        </span>
                      </Show>
                      <Show when={item.images && item.images.length > 0}>
                        <span class="chat-composer-queue-img-tag">
                          {item.images!.length}{copy.imageCountSuffix}
                        </span>
                      </Show>
                      <Show when={item.dispatchFailed}>
                        <span class="chat-composer-queue-failed-tag">{copy.queueDispatchFailed}</span>
                      </Show>
                    </div>
                    <div class="chat-composer-queue-actions">
                      <Show when={props.onSendQueuedNow && !isEditing()}>
                        <button
                          type="button"
                          class="chat-composer-queue-icon-btn is-send-now"
                          title={
                            props.canSendQueuedNow === false
                              ? "正在创建新会话，暂不可插队发送"
                              : props.submissionBlocked
                                ? "正在重新发送，请稍候"
                                : "立即插队发送"
                          }
                          aria-label="立即插队发送"
                          disabled={props.disabled || Boolean(props.submissionBlocked) || props.canSendQueuedNow === false}
                          onClick={() => {
                            if (props.disabled || props.submissionBlocked || props.canSendQueuedNow === false) return;
                            queueHover.clear();
                            props.onSendQueuedNow?.(item.id);
                          }}
                        >
                          <ArrowUp size={12} />
                        </button>
                      </Show>
                      <Show when={!isEditing()}>
                        <button
                          type="button"
                          class="chat-composer-queue-icon-btn"
                          title={isDraftEmpty() ? copy.restoreQueued : copy.restoreQueuedNeedsEmptyDraft}
                          aria-label={copy.restoreQueued}
                          disabled={!isDraftEmpty()}
                          onClick={() => restoreQueueItem(item)}
                        >
                          <CornerDownRight size={12} />
                        </button>
                      </Show>
                      <button
                        type="button"
                        class="chat-composer-queue-icon-btn"
                        data-edit-queued-id={item.id}
                        title={copy.editQueued}
                        aria-label={copy.editQueued}
                        aria-expanded={isEditing()}
                        disabled={Boolean(queueEdit())}
                        onClick={() => startEditQueueItem(item)}
                      >
                        <Pencil size={11} />
                      </button>
                      <button
                        type="button"
                        class="chat-composer-queue-icon-btn is-danger"
                        title={copy.removeQueued}
                        aria-label={copy.removeQueued}
                        onClick={() => {
                          queueHover.clear();
                          removeQueueItem(item.id);
                        }}
                      >
                        <X size={12} />
                      </button>
                    </div>
                  </div>
                );
              }}
            </For>
          </div>
        </div>
      </Show>

      <Show when={queueEdit()} keyed>
        {(edit) => {
          const [draft, setDraft] = createSignal(edit.draft);
          return (
            <div class="chat-composer-queue-editor" role="group" aria-label={copy.editQueued}>
              <div class="chat-composer-queue-editor-title">{copy.editQueued}</div>
              <ChatComposer
                value={draft().rawText}
                onInput={(rawText) => setDraft((prev) => ({ ...prev, rawText }))}
                ordered={draft().ordered}
                onOrderedChange={(ordered) => setDraft((prev) => ({ ...prev, ordered }))}
                images={draft().images}
                onImagesChange={(images) => setDraft((prev) => ({ ...prev, images }))}
                quotes={draft().quotes}
                onQuotesChange={(quotes) => setDraft((prev) => ({ ...prev, quotes }))}
                pastedBlocks={draft().pastedBlocks}
                onPastedBlocksChange={(pastedBlocks) => setDraft((prev) => ({ ...prev, pastedBlocks }))}
                onSend={() => {}}
                onSendPayload={(payload) => commitEditQueueItem(edit, payload)}
                onCancelEdit={() => closeQueueEdit(edit, true)}
                onStop={() => {}}
                canSend={hasComposerDraftContent({ ...draft(), rawText: draft().rawText.trim() })}
                disabled={false}
                pending={false}
                stopping={false}
                models={[]}
                selectedModel=""
                onSelectModel={() => {}}
                slashCommands={props.slashCommands}
                fileCandidates={props.fileCandidates}
                mentionScope={props.mentionScope}
                mentionConversationKey={edit.id}
                mentionConversations={props.mentionConversations}
                onOpenFileCitation={props.onOpenFileCitation}
                longPasteThreshold={props.longPasteThreshold}
                sendShortcut="ctrl_enter"
                placeholder={copy.editQueued}
                inputAriaLabel={copy.editQueued}
                modelAriaLabel=""
                loadingModelsLabel=""
                sendLabel={copy.saveChanges}
                showSubmitLabel
                stopLabel=""
                stoppingLabel=""
                connectionModeLabel=""
                enterHintLabel={copy.queueEditShortcut}
                inputRef={(el) => queueMicrotask(() => restoreOverlayFocus(el))}
              />
            </div>
          );
        }}
      </Show>

      {/* Docked reply suggestion capsules right above the composer card */}
      <Show when={!props.pending && (props.replySuggestions?.length ?? 0) > 0}>
        <div class="chat-composer-reply-chips" role="group" aria-label={copy.followUps}>
          <For each={props.replySuggestions ?? []}>
            {(suggestion) => {
              const isAdded = () => draftContainsSuggestion(props.value ?? "", suggestion);
              return (
                <button
                  type="button"
                  class="chat-composer-reply-chip"
                  classList={{ "is-selected": isAdded() }}
                  aria-pressed={isAdded()}
                  title={isAdded() ? `${suggestion}（已填入输入框，点击移除）` : copy.followUpHint(suggestion)}
                  disabled={props.disabled}
                  onClick={() => {
                    props.onSelectReplySuggestion?.(suggestion, "fill");
                  }}
                >
                  <Show when={isAdded()}>
                    <Check size={11} class="chat-composer-reply-chip-check" />
                  </Show>
                  <span>{suggestion}</span>
                </button>
              );
            }}
          </For>
        </div>
      </Show>

      {/* Main composer card */}
      <form
        class="chat-composer-card"
        data-native-drop-target={props.nativeDropRef ? "" : undefined}
        classList={{
          "is-disabled": props.disabled,
          "is-pending": props.pending,
          "is-dragging-files":
            draggingFiles() ||
            draggingConversation() ||
            draggingProjectFile() ||
            Boolean(props.nativeDropPoint),
        }}
        onSubmit={handleSubmit}
        onDragEnter={handleDragEnter}
        onDragOver={handleDragOver}
        onDragLeave={handleDragLeave}
        onDrop={handleDrop}
      >
        {/* Drag-and-drop overlay */}
        <Show when={!dropTarget() && (
          draggingFiles() || draggingConversation() || draggingProjectFile() || props.nativeDropPoint
        )}>
          <div class="chat-composer-drop-overlay" role="status">
            <Show
              when={draggingConversation()}
              fallback={
                <Show when={draggingProjectFile()} fallback={<ImagePlus size={18} />}>
                  <FileText size={18} />
                </Show>
              }
            >
              <MessageSquare size={18} />
            </Show>
            <span>
              {props.nativeDropPoint ? copy.nativeDropFallback : draggingConversation()
                ? zh.span
                : draggingProjectFile()
                  ? "松开以引用文件"
                  : "松开以添加图片或文件"}
            </span>
          </div>
        </Show>
        <Show when={dropTarget()}>
          {(target) => (
            <Portal>
              <span class="chat-composer-drop-target" aria-hidden="true"
                style={{ left: `${target().x}px`, top: `${target().y}px`, height: `${target().height}px` }} />
            </Portal>
          )}
        </Show>
        <Show when={pasteNotice()}>
          <div class="chat-composer-paste-notice" role="status">{pasteNotice()}</div>
        </Show>

        {/* @ Mention & / Slash command autocomplete popup */}
        <Show when={autocompleteMenuOpen()}>
          <div
            ref={autocompleteEl}
            class="chat-composer-ac-popup"
            role="listbox"
            aria-label={
              autocompleteState()?.kind === "slash" ? copy.slashCommand : zh.chatComposerAcPopup
            }
          >
            <div class="chat-composer-ac-header">
              <span>
                {autocompleteState()?.kind === "slash"
                  ? copy.slashInstructions
                  : props.mentionScope ? copy.fileMentionInstructions : zh.span2}
              </span>
              <Show when={autocompleteState()?.kind === "mention" && props.mentionScope}>
                <button
                  type="button"
                  class="chat-composer-queue-icon-btn"
                  tabIndex={-1}
                  title={copy.refreshFileCandidates}
                  aria-label={copy.refreshFileCandidates}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={refreshMentionFiles}
                >
                  <RefreshCw size={12} />
                </button>
              </Show>
            </div>
            <div class="chat-composer-ac-list">
              <For each={autocompleteOptions()} fallback={
                <div class="chat-composer-ac-header" role="status">
                  {fileLookup().error ? copy.fileCandidateError : fileLookup().loading ? copy.fileCandidateLoading : copy.fileCandidateEmpty}
                </div>
              }>
                {(option, idx) => (
                  <button
                    type="button"
                    role="option"
                    aria-selected={acIndex() === idx()}
                    class="chat-composer-ac-item"
                    classList={{ "is-active": acIndex() === idx() }}
                    onMouseEnter={() => setAcIndex(idx())}
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => applyAutocompleteOption(option)}
                  >
                    <Show
                      when={option.kind === "slash" && option}
                      fallback={
                        <Show
                          when={option.kind === "conversation" && option}
                          fallback={
                            <Show when={option.kind === "mention" && option}>
                              {(m) => (
                                <>
                                  <span class="chat-composer-ac-icon">
                                    <Show when={m().isDir} fallback={<FileText size={13} />}>
                                      <Folder size={13} />
                                    </Show>
                                  </span>
                                  <span class="chat-composer-ac-main">
                                    <span class="chat-composer-ac-name">{m().baseName}</span>
                                    <Show when={m().dirName}>
                                      <span class="chat-composer-ac-sub">{m().dirName}</span>
                                    </Show>
                                  </span>
                                  <Show when={m().rootLabel}>
                                    <span class="chat-composer-ac-badge">{m().rootLabel}</span>
                                  </Show>
                                </>
                              )}
                            </Show>
                          }
                        >
                          {(c) => (
                            <>
                              <span class="chat-composer-ac-icon is-slash">
                                <MessageSquare size={12} />
                              </span>
                              <span class="chat-composer-ac-main">
                                <span class="chat-composer-ac-name">{c().item.title || zh.cleanTitle}</span>
                                <Show when={c().item.projectName}>
                                  <span class="chat-composer-ac-sub">{c().item.projectName}</span>
                                </Show>
                              </span>
                              <span class="chat-composer-ac-badge">{zh.chatComposerAcBadge}</span>
                            </>
                          )}
                        </Show>
                      }
                    >
                      {(s) => (
                        <>
                          <span class="chat-composer-ac-icon is-slash">
                            <Slash size={12} />
                          </span>
                          <span class="chat-composer-ac-main">
                            <span class="chat-composer-ac-name">{s().displayName}</span>
                            <span class="chat-composer-ac-sub">{s().item.description}</span>
                          </span>
                          <Show when={s().item.source}>
                            <span class="chat-composer-ac-badge">
                              {s().item.source === "builtin" ? copy.builtIn : s().item.source}
                            </span>
                          </Show>
                        </>
                      )}
                    </Show>
                  </button>
                )}
              </For>
            </div>
          </div>
        </Show>

        {/* Long-paste text capsules (images live inline inside the input box) */}
        <Show when={activePastes().length > 0}>
          <div class="chat-composer-attachments">
            <For each={activePastes()}>
              {(capsule) => (
                <div class="chat-composer-paste-chip">
                  <button
                    type="button"
                    class="chat-composer-paste-trigger"
                    title={copy.pasteCapsuleHint}
                    onClick={() => openPasteModal(capsule)}
                  >
                    <FileText size={12} />
                    <span>
                      {capsule.label
                        ? `${capsule.label} (${capsule.lineCount}${copy.linesEnd})`
                        : `${copy.pasteSummaryStart}${capsule.charCount}${copy.charactersBetween}${capsule.lineCount}${copy.linesEnd}`}
                    </span>
                  </button>
                  <button
                    type="button"
                    class="chat-composer-chip-remove"
                    aria-label={copy.removePaste}
                    title={copy.removePaste}
                    onClick={() => removePaste(capsule.id)}
                  >
                    <X size={11} />
                  </button>
                </div>
              )}
            </For>
          </div>
        </Show>

        <div
          ref={(el) => {
            editorEl = el;
            props.inputRef?.(el);
          }}
          class="chat-composer-input"
          classList={{ "is-disabled": props.disabled }}
          contentEditable={!props.disabled}
          role="textbox"
          aria-multiline="true"
          aria-disabled={props.disabled}
          aria-label={props.inputAriaLabel}
          data-empty={isEditorEmpty() ? "true" : "false"}
          data-placeholder={
            props.awaitingApproval
              ? copy.approvalPlaceholder
              : props.pending
                ? copy.queuePlaceholder
                : props.placeholder
          }
          onCompositionStart={() => {
            rememberEdit();
            isComposing = true;
            setIsEditorEmpty(false);
          }}
          onCompositionUpdate={() => {
            setIsEditorEmpty(false);
          }}
          onCompositionEnd={() => {
            isComposing = false;
            syncFromEditor();
          }}
          onInput={() => {
            if (isComposing) return;
            syncFromEditor();
          }}
          onBeforeInput={(event) => {
            if (event.inputType === "historyUndo" || event.inputType === "historyRedo") {
              event.preventDefault();
              revisitEdit(event.inputType === "historyRedo");
            } else if (!event.isComposing) rememberEdit();
          }}
          onCopy={(event) => copyDraftSelection(event)}
          onCut={(event) => copyDraftSelection(event, true)}
          onClick={syncCaret}
          onFocus={() => {
            setEditorFocused(true);
            if (!savedRange && lastOrdered) restoreEditorSelection(lastOrdered.selection);
          }}
          onBlur={() => {
            isComposing = false;
            setEditorFocused(false);
            syncCaret();
          }}
          onKeyUp={(e) => {
            if (isCompositionKey(e, isComposing)) return;
            if (
              e.key !== "ArrowUp" &&
              e.key !== "ArrowDown" &&
              e.key !== "Enter" &&
              e.key !== "Escape" &&
              e.key !== "Tab"
            ) {
              syncCaret();
            }
          }}
          onPaste={handlePaste}
          onKeyDown={handleKeyDown}
        />

        {/* Portal hover preview for inline image chips */}
        <Show when={hoveredInlineImg()}>
          {(hovered) => (
            <Portal>
              <div
                class="chat-composer-img-preview-popover is-portal"
                role="tooltip"
                style={{
                  left: `${hovered().left}px`,
                  top: `${hovered().top}px`,
                }}
              >
                <img src={hovered().img.previewUrl} alt={hovered().img.name} />
                <div class="chat-composer-img-preview-meta">
                  <span class="chat-composer-img-preview-name">
                    {copy.thumbnailImagePrefix}{hovered().img.index} - {hovered().img.name}
                  </span>
                  <span>{hovered().img.mimeType}</span>
                </div>
              </div>
            </Portal>
          )}
        </Show>

        {/* Portal hover preview for inline quote chips */}
        <Show when={hoveredInlineQuote()}>
          {(hovered) => (
            <Portal>
              <div
                class="chat-composer-quote-preview-popover is-portal"
                role="tooltip"
                style={{
                  left: `${hovered().left}px`,
                  top: `${hovered().top}px`,
                }}
              >
                <div class="chat-composer-quote-preview-head">
                  <span class="chat-composer-inline-quote-mark" aria-hidden="true">❝</span>
                  <span>{zh.span3}{hovered().quote.index}</span>
                </div>
                <div class="chat-composer-quote-preview-body">{hovered().quote.text}</div>
              </div>
            </Portal>
          )}
        </Show>

        {/* Portal hover preview for truncated queued message items */}
        <Show when={hoveredQueueItem()}>
          {(hovered) => {
            const previewText = () => {
              const raw = hovered().text.trim();
              return raw.length > 600 ? `${raw.slice(0, 600).trimEnd()}…` : raw;
            };
            const lineCount = () => hovered().text.split(/\r?\n/).length;
            return (
              <Portal>
                <div
                  class="chat-composer-queue-preview-popover is-portal"
                  role="tooltip"
                  style={{
                    left: `${hovered().left}px`,
                    top: `${hovered().top}px`,
                  }}
                >
                  <div class="chat-composer-queue-preview-head">
                    <span class="chat-composer-queue-preview-badge">#{hovered().index}</span>
                    <span>{zh.span4}</span>
                    <span class="chat-composer-queue-preview-meta">
                      {hovered().text.length}{zh.chatComposerQueuePreviewMeta}{lineCount()}{zh.chatComposerQueuePreviewMeta2}
                      <Show when={hovered().imageCount > 0}>
                        {zh.chatComposerQueuePreviewMeta3(hovered().imageCount)}
                      </Show>
                    </span>
                  </div>
                  <div class="chat-composer-queue-preview-body">{previewText()}</div>
                </div>
              </Portal>
            );
          }}
        </Show>

        {/* Hidden file input for toolbar attach-image button */}
        <input
          ref={fileInputEl}
          type="file"
          accept="image/*"
          multiple
          class="chat-composer-hidden-file"
          tabIndex={-1}
          onChange={(e) => {
            const files = Array.from(e.currentTarget.files ?? []);
            if (files.length > 0) {
              void ingestImageFiles(files);
            }
            e.currentTarget.value = "";
          }}
        />

        <div class="chat-composer-bar">
          <div class="chat-composer-left">
            <button
              type="button"
              class="chat-composer-tool-btn"
              disabled={props.disabled}
              title={copy.addImageHint}
              aria-label={copy.addImage}
              onClick={() => fileInputEl?.click()}
            >
              <ImagePlus size={14} />
            </button>

            <Show when={props.onOpenBtw}>
              <button
                type="button"
                class="chat-composer-btw-btn"
                classList={{ "has-threads": (props.btwActiveCount ?? 0) > 0 }}
                disabled={props.disabled}
                title={zh.title}
                aria-label={zh.ariaLabel}
                onClick={() => props.onOpenBtw?.()}
              >
                <CornerDownRight size={12} />
                <span>/btw</span>
                <Show when={(props.btwActiveCount ?? 0) > 0}>
                  <span class="chat-composer-btw-count">{props.btwActiveCount}</span>
                </Show>
              </button>
            </Show>

            <div
              ref={modelRootRef}
              class="chat-composer-model-select"
              classList={{
                "is-open": modelMenuOpen(),
                "is-disabled": props.models.length === 0,
              }}
            >
              <button
                ref={modelTriggerRef}
                type="button"
                role="combobox"
                class="chat-composer-model-trigger"
                disabled={props.models.length === 0}
                aria-label={props.modelAriaLabel}
                aria-haspopup="listbox"
                aria-expanded={modelMenuOpen()}
                aria-controls={modelMenuOpen() ? modelListboxId : undefined}
                aria-activedescendant={
                  modelMenuOpen() && modelActiveIndex() >= 0
                    ? `${modelListboxId}-opt-${modelActiveIndex()}`
                    : undefined
                }
                title={currentModel()?.label ?? activeModelTriggerLabel()}
                onClick={() => {
                  if (modelMenuOpen()) {
                    closeModelMenu(false);
                  } else {
                    openModelMenu();
                  }
                }}
                onKeyDown={handleModelTriggerKeyDown}
              >
                <span class="chat-composer-model-leading" aria-hidden="true">
                  <Sparkles size={13} />
                </span>
                <span
                  class="chat-composer-model-value"
                  classList={{ "is-placeholder": !activeModelGroup() && !currentModel() }}
                >
                  {activeModelTriggerLabel()}
                </span>
                <ChevronDown class="chat-composer-model-chevron" size={13} aria-hidden="true" />
              </button>
            </div>

            {/* PowerSlider two-stage reasoning effort picker */}
            <Show when={showEffortControl()}>
              <button
                ref={powerTriggerRef}
                type="button"
                class="chat-composer-power-trigger"
                classList={{ "is-open": powerOpen(), [`effort-${effectiveEffort()}`]: true }}
                disabled={props.disabled}
                aria-haspopup="dialog"
                aria-expanded={powerOpen()}
                aria-label={copy.effortTitle(currentEffortMeta().label)}
                title={copy.effortTitleRemembered(currentEffortMeta().label)}
                onClick={togglePowerPopover}
              >
                <Gauge size={12} />
                <span class="chat-composer-power-bars" aria-hidden="true">
                  <For each={[1, 2, 3, 4]}>
                    {(bar) => (
                      <span
                        class="chat-composer-power-bar"
                        classList={{ "is-lit": bar <= currentEffortMeta().bars }}
                      />
                    )}
                  </For>
                </span>
                <span class="chat-composer-power-label">{currentEffortMeta().short}</span>
              </button>
            </Show>

            {/* Per-conversation approval safety policy selector */}
            <Show when={showApprovalControl()}>
              <button
                ref={approvalTriggerRef}
                type="button"
                role="combobox"
                class="chat-composer-approval-trigger"
                classList={{
                  "is-open": approvalMenuOpen(),
                  "is-overridden": isApprovalOverridden(),
                  "is-auto-safe": effectiveApprovalPolicy() === "auto_safe",
                  "is-auto-all": effectiveApprovalPolicy() === "auto_all",
                }}
                disabled={props.disabled}
                aria-label={zh.approvalAriaLabel}
                aria-haspopup="listbox"
                aria-expanded={approvalMenuOpen()}
                aria-controls={approvalMenuOpen() ? approvalListboxId : undefined}
                aria-activedescendant={
                  approvalMenuOpen()
                    ? `${approvalListboxId}-opt-${approvalActiveIndex()}`
                    : undefined
                }
                title={approvalTriggerTitle()}
                onClick={() => {
                  if (approvalMenuOpen()) {
                    closeApprovalMenu(false);
                  } else {
                    openApprovalMenu();
                  }
                }}
                onKeyDown={handleApprovalTriggerKeyDown}
              >
                <span class="chat-composer-approval-icon" aria-hidden="true">
                  <Show
                    when={effectiveApprovalPolicy() === "auto_all"}
                    fallback={
                      <Show
                        when={effectiveApprovalPolicy() === "auto_safe"}
                        fallback={<Shield size={12} />}
                      >
                        <ShieldCheck size={12} />
                      </Show>
                    }
                  >
                    <ShieldAlert size={12} />
                  </Show>
                </span>
                <span class="chat-composer-approval-label">
                  {approvalPolicyShortLabel(effectiveApprovalPolicy())}
                </span>
                <span
                  class="chat-composer-approval-tag"
                  classList={{
                    "is-override": isApprovalOverridden(),
                    "is-auto-all": effectiveApprovalPolicy() === "auto_all",
                  }}
                >
                  {isApprovalOverridden() ? zh.approvalTagOverride : zh.approvalTagDefault}
                </span>
                <ChevronDown class="chat-composer-approval-chevron" size={11} aria-hidden="true" />
              </button>
            </Show>
          </div>

          <div class="chat-composer-right">
            <Show when={props.onCancelEdit}>
              <button type="button" class="md-inline-editor-btn" onClick={props.onCancelEdit}>{commonText.cancel}</button>
            </Show>
            <Show
              when={props.pending}
              fallback={
                <button
                  type="submit"
                  class="chat-composer-send"
                  title={`${props.sendLabel} · ${props.enterHintLabel}`}
                  aria-label={props.sendLabel}
                  disabled={!effectiveCanSend()}
                >
                  <Show when={props.showSubmitLabel} fallback={<ArrowUp size={16} strokeWidth={2.25} />}>
                    {props.sendLabel}
                  </Show>
                </button>
              }
            >
              <Show when={!props.submissionBlocked && canQueueNow()}>
                <button
                  type="button"
                  class="chat-composer-queue-btn"
                  onClick={enqueueCurrentDraft}
                  title={copy.enqueueWithShortcut}
                  aria-label={copy.enqueue}
                >
                  <ListPlus size={13} />
                  <span>{copy.queue}</span>
                </button>
              </Show>
              <button
                type="button"
                class="chat-composer-stop"
                disabled={props.stopping}
                onClick={() => props.onStop()}
                title={props.stopping ? props.stoppingLabel : props.stopLabel}
                aria-label={props.stopping ? props.stoppingLabel : props.stopLabel}
              >
                <Square size={11} fill="currentColor" />
                <span>{props.stopping ? props.stoppingLabel : props.stopLabel}</span>
              </button>
            </Show>
          </div>
        </div>
      </form>

      {/* Unified grouped model dropdown popover */}
      <Show when={modelMenuOpen() && modelMenuPos()}>
        {(pos) => (
          <Portal>
            <div
              ref={modelPopoverRef}
              id={modelListboxId}
              role="listbox"
              aria-label={props.modelAriaLabel}
              class="chat-composer-model-popover"
              classList={{
                "is-up": pos().direction === "up",
                "is-down": pos().direction === "down",
              }}
              style={{
                left: `${pos().left}px`,
                top: pos().top !== undefined ? `${pos().top}px` : undefined,
                bottom: pos().bottom !== undefined ? `${pos().bottom}px` : undefined,
                "min-width": `${pos().minWidth}px`,
                "max-width": `${pos().maxWidth}px`,
                "max-height": `${pos().maxHeight}px`,
              }}
            >
              <Show
                when={modelFamilySections().length > 0}
                fallback={<div class="chat-composer-model-empty">{zh.chatComposerModelEmpty}</div>}
              >
                <For each={modelFamilySections()}>
                  {(section, secIdx) => (
                    <div
                      class="chat-composer-model-section"
                      classList={{ "has-divider": secIdx() > 0 }}
                      role="group"
                      aria-label={section.family}
                    >
                      <div class="chat-composer-model-section-header">{section.family}</div>
                      <For each={section.items}>
                        {(entry) => {
                          const isSelected = () => activeModelGroup()?.key === entry.group.key;
                          const isHighlighted = () => modelActiveIndex() === entry.flatIndex;
                          const effortCount = () => entry.group.supportedEfforts.length;
                          return (
                            <div
                              id={`${modelListboxId}-opt-${entry.flatIndex}`}
                              role="option"
                              aria-selected={isSelected()}
                              data-model-option-index={entry.flatIndex}
                              class="chat-composer-model-option"
                              classList={{
                                "is-selected": isSelected(),
                                "is-highlighted": isHighlighted(),
                              }}
                              onMouseEnter={() => setModelActiveIndex(entry.flatIndex)}
                              onMouseDown={(event) => event.preventDefault()}
                              onClick={() => commitModelIndex(entry.flatIndex)}
                            >
                              <span class="chat-composer-model-option-label">
                                {groupDisplayLabel(entry.group)}
                              </span>
                              <Show when={effortCount() >= 2}>
                                <span
                                  class="chat-composer-model-effort-pill"
                                  title={zh.title2(effortCount())}
                                >
                                  {effortCount()}{zh.chatComposerModelEffortPill}
                                </span>
                              </Show>
                              <span class="chat-composer-model-check" aria-hidden="true">
                                <Show when={isSelected()}>
                                  <Check size={13} />
                                </Show>
                              </span>
                            </div>
                          );
                        }}
                      </For>
                    </div>
                  )}
                </For>
              </Show>
            </div>
          </Portal>
        )}
      </Show>

      {/* PowerSlider two-stage popover */}
      <Show when={powerOpen() && showEffortControl() && powerPos()}>
        {(pos) => (
          <Portal>
            <div
              ref={powerPopoverRef}
              class="chat-composer-power-popover"
              role="dialog"
              aria-label={copy.effortSettings}
              style={{
                left: `${pos().left}px`,
                bottom: `${pos().bottom}px`,
              }}
            >
              <div class="chat-composer-power-stage1">
                <Sparkles size={12} class="chat-composer-power-stage-icon" />
                <span class="chat-composer-power-model-name">
                  {activeModelGroup()?.baseLabel ?? currentModel()?.label ?? (props.selectedModel || copy.currentModel)}
                </span>
                <span class="chat-composer-power-saved-tag">{copy.rememberPerModel}</span>
              </div>

              <div class="chat-composer-power-stage2">
                <div class="chat-composer-power-head">
                  <span>{copy.effort}</span>
                  <span class="chat-composer-power-current">{currentEffortMeta().label}</span>
                </div>

                <input
                  type="range"
                  class="chat-composer-power-range"
                  min={0}
                  max={3}
                  step={1}
                  aria-label={copy.effortSlider}
                  value={EFFORT_LEVELS.findIndex((e) => e.id === effectiveEffort())}
                  onInput={(e) => {
                    const idx = Number.parseInt(e.currentTarget.value, 10);
                    const picked = EFFORT_LEVELS[idx];
                    const group = activeModelGroup();
                    if (!picked || !group) return;
                    if (group.variants[picked.id]) {
                      selectEffort(picked.id);
                      return;
                    }
                    const snapped = nearestSupportedEffort(group, idx);
                    if (snapped) {
                      const snappedIdx = EFFORT_ORDER.indexOf(snapped);
                      e.currentTarget.value = String(snappedIdx);
                      selectEffort(snapped);
                    }
                  }}
                />

                <div class="chat-composer-power-segments" role="radiogroup" aria-label={copy.effortLevel}>
                  <For each={EFFORT_LEVELS}>
                    {(lvl) => {
                      const isSupported = () => Boolean(activeModelGroup()?.variants[lvl.id]);
                      const isSelected = () => effectiveEffort() === lvl.id && isSupported();
                      return (
                        <button
                          type="button"
                          role="radio"
                          aria-checked={isSelected()}
                          aria-disabled={!isSupported()}
                          disabled={!isSupported()}
                          title={isSupported() ? lvl.desc : zh.chatComposerPowerSeg}
                          class="chat-composer-power-seg"
                          classList={{
                            "is-selected": isSelected(),
                            "is-unsupported": !isSupported(),
                          }}
                          onClick={() => {
                            if (isSupported()) selectEffort(lvl.id);
                          }}
                        >
                          {lvl.label}
                        </button>
                      );
                    }}
                  </For>
                </div>

                <p class="chat-composer-power-desc">{currentEffortMeta().desc}</p>
                <Show when={unsupportedEffortLabels().length > 0}>
                  <p class="chat-composer-power-unsupported-hint">
                    {zh.chatComposerPowerUnsupportedHint}{unsupportedEffortLabels().join(" / ")}
                  </p>
                </Show>
              </div>
            </div>
          </Portal>
        )}
      </Show>

      {/* Per-conversation approval policy selector popover */}
      <Show when={approvalMenuOpen() && showApprovalControl() && approvalMenuPos()}>
        {(pos) => (
          <Portal>
            <div
              ref={approvalPopoverRef}
              id={approvalListboxId}
              role="listbox"
              aria-label={zh.approvalAriaLabel}
              class="chat-composer-approval-popover"
              classList={{
                "is-up": pos().direction === "up",
                "is-down": pos().direction === "down",
              }}
              style={{
                left: `${pos().left}px`,
                top: pos().top !== undefined ? `${pos().top}px` : undefined,
                bottom: pos().bottom !== undefined ? `${pos().bottom}px` : undefined,
                width: `${pos().width}px`,
              }}
              onMouseDown={(event) => event.preventDefault()}
            >
              <div class="chat-composer-approval-head">
                <span class="chat-composer-approval-head-title">
                  <Shield size={12} />
                  <span>{zh.approvalPopoverTitle}</span>
                </span>
                <span class="chat-composer-approval-scope-tag">{zh.approvalPopoverScopeTag}</span>
              </div>

              <div class="chat-composer-approval-options">
                <For each={approvalOptions()}>
                  {(opt, idx) => {
                    const isSelected = () => selectedApprovalOptionIndex() === idx();
                    const isHighlighted = () => approvalActiveIndex() === idx();
                    return (
                      <div
                        id={`${approvalListboxId}-opt-${idx()}`}
                        role="option"
                        aria-selected={isSelected()}
                        class="chat-composer-approval-option"
                        classList={{
                          "is-selected": isSelected(),
                          "is-highlighted": isHighlighted(),
                          "is-danger-option": opt.tone === "danger",
                        }}
                        onMouseEnter={() => setApprovalActiveIndex(idx())}
                        onMouseDown={(event) => event.preventDefault()}
                        onClick={() => commitApprovalOption(idx())}
                      >
                        <span class="chat-composer-approval-opt-icon" aria-hidden="true">
                          <Show
                            when={opt.tone === "danger"}
                            fallback={
                              <Show
                                when={opt.tone === "balanced"}
                                fallback={<Shield size={13} />}
                              >
                                <ShieldCheck size={13} />
                              </Show>
                            }
                          >
                            <ShieldAlert size={13} />
                          </Show>
                        </span>
                        <span class="chat-composer-approval-opt-body">
                          <span class="chat-composer-approval-opt-label">{opt.label}</span>
                          <span class="chat-composer-approval-opt-desc">{opt.desc}</span>
                        </span>
                        <span class="chat-composer-approval-opt-check" aria-hidden="true">
                          <Show when={isSelected()}>
                            <Check size={13} />
                          </Show>
                        </span>
                      </div>
                    );
                  }}
                </For>
              </div>

              <p class="chat-composer-approval-note">
                <AlertTriangle size={11} />
                <span>{zh.approvalSafetyNote}</span>
              </p>
            </div>
          </Portal>
        )}
      </Show>

      {/* Long-paste inspection / edit / expand modal */}
      <Show when={editingPaste()}>
        {(capsule) => (
          <Portal>
            <div
              class="chat-composer-modal-backdrop"
              onClick={(e) => {
                if (e.target === e.currentTarget) closePasteModal();
              }}
            >
              <div
                class="chat-composer-paste-modal"
                role="dialog"
                aria-modal="true"
                aria-label={copy.editPaste}
                onKeyDown={(event) => {
                  event.stopPropagation();
                  if (isCompositionKey(event)) return;
                  if (event.key === "Escape") {
                    event.preventDefault();
                    closePasteModal();
                  } else trapOverlayTab(event, event.currentTarget);
                }}
              >
                <div class="chat-composer-paste-modal-header">
                  <div class="chat-composer-paste-modal-title">
                    <FileText size={15} />
                    <span>{capsule().label || `${copy.pasteNumberPrefix}${capsule().index}`}</span>
                    <span class="chat-composer-paste-modal-meta">
                      {pasteModalDraft().length}{copy.pasteCharactersBetween}{pasteModalDraft().split(/\r?\n/).length}{copy.pasteLineSuffix}
                    </span>
                  </div>
                  <button
                    type="button"
                    class="chat-composer-modal-close"
                    aria-label={commonText.close}
                    onClick={() => closePasteModal()}
                  >
                    <X size={15} />
                  </button>
                </div>

                <textarea
                  class="chat-composer-paste-modal-textarea"
                  ref={(el) => queueMicrotask(() => restoreOverlayFocus(el))}
                  value={pasteModalDraft()}
                  onInput={(e) => setPasteModalDraft(e.currentTarget.value)}
                />

                <div class="chat-composer-paste-modal-footer">
                  <div class="chat-composer-paste-modal-left">
                    <button
                      type="button"
                      class="chat-composer-modal-btn is-subtle"
                      onClick={() => expandPasteToTextarea(capsule().id)}
                    >
                      <Maximize2 size={13} />
                      <span>{copy.expandPaste}</span>
                    </button>
                    <button
                      type="button"
                      class="chat-composer-modal-btn is-danger"
                      onClick={() => removePaste(capsule().id)}
                    >
                      <Trash2 size={13} />
                      <span>{commonText.delete}</span>
                    </button>
                  </div>
                  <div class="chat-composer-paste-modal-right">
                    <button
                      type="button"
                      class="chat-composer-modal-btn is-subtle"
                      onClick={() => closePasteModal()}
                    >
                      {commonText.cancel}
                    </button>
                    <button
                      type="button"
                      class="chat-composer-modal-btn is-primary"
                      onClick={savePasteModal}
                    >
                      {copy.saveChanges}
                    </button>
                  </div>
                </div>
              </div>
            </div>
          </Portal>
        )}
      </Show>

      {/* Clean footer row below card (existing metadata + optional Phase 2 telemetry pills) */}
      <div class="chat-composer-footer" style={props.onCancelEdit ? { display: "none" } : undefined}>
        <div class="chat-composer-footer-meta">
          <span
            class="chat-composer-host"
            title={[props.connectionModeLabel, props.enterHintLabel].join(" · ")}
          >
            {props.hostLabel || props.connectionModeLabel}
          </span>

          <Show when={props.resumedBadge}>
            <span class="chat-composer-sep" aria-hidden="true" />
            <span class="chat-composer-resumed">
              <MessageSquare size={11} />
              <span>{props.resumedBadge}</span>
            </span>
          </Show>
        </div>

        <Show when={hasTelemetryPills()}>
          <div class="chat-composer-status-pills">
            {/* Git status pill */}
            <Show when={props.gitStatus}>
              {(git) => (
                <button
                  type="button"
                  class="chat-composer-status-pill is-clickable"
                  title={copy.currentBranch(git().branch)}
                  onClick={() => props.onOpenGitDiff?.()}
                >
                  <GitBranch size={11} />
                  <span class="status-pill-branch">{git().branch}</span>
                  <span class="status-pill-git-add">+{git().added}</span>
                  <span class="status-pill-git-slash">/</span>
                  <span class="status-pill-git-del">-{git().removed}</span>
                </button>
              )}
            </Show>

            {/* Dual-ring Quota pill */}
            <Show when={props.quotaStatus}>
              {(quota) => {
                const fivePct = () => clampPct(quota().fiveHourRemainingPct);
                const weekPct = () => clampPct(quota().weeklyRemainingPct);
                const hasFive = () => quota().fiveHourRemainingPct !== null && quota().fiveHourRemainingPct !== undefined;
                const hasWeek = () => quota().weeklyRemainingPct !== null && quota().weeklyRemainingPct !== undefined;
                return (
                  <div class="chat-composer-pill-wrap">
                    <button
                      type="button"
                      class="chat-composer-status-pill"
                      classList={{ "is-clickable": Boolean(props.onOpenQuota) }}
                      onClick={() => props.onOpenQuota?.()}
                    >
                      <svg
                        class="status-dual-ring"
                        width="14"
                        height="14"
                        viewBox="0 0 18 18"
                        aria-hidden="true"
                      >
                        <circle class="ring-track" cx="9" cy="9" r="7" />
                        <Show when={hasFive()}>
                          <circle
                            class={`ring-fill tone-${toneForRemaining(fivePct())}`}
                            cx="9"
                            cy="9"
                            r="7"
                            stroke-dasharray={`${2 * Math.PI * 7}`}
                            stroke-dashoffset={`${ringDashOffset(7, fivePct())}`}
                          />
                        </Show>
                        <circle class="ring-track" cx="9" cy="9" r="4.2" />
                        <Show when={hasWeek()}>
                          <circle
                            class={`ring-fill tone-${toneForRemaining(weekPct())}`}
                            cx="9"
                            cy="9"
                            r="4.2"
                            stroke-dasharray={`${2 * Math.PI * 4.2}`}
                            stroke-dashoffset={`${ringDashOffset(4.2, weekPct())}`}
                          />
                        </Show>
                      </svg>
                      <span class="status-pill-label">{copy.quotaLabel}</span>
                      <span>
                        <Show when={hasFive()} fallback={copy.weeklyPercent(Math.round(weekPct()))}>
                          5h {Math.round(fivePct())}%
                        </Show>
                        <Show when={hasFive() && hasWeek()}>
                          {" / "}{copy.weeklyPrefix}{Math.round(weekPct())}%
                        </Show>
                      </span>
                    </button>

                    <div class="chat-composer-pill-tooltip" role="tooltip">
                      <div class="pill-tooltip-title">{copy.quotaRemaining}</div>
                      <Show when={hasFive()}>
                        <div class="pill-tooltip-row">
                          <span>{copy.fiveHourWindow}</span>
                          <span class={`tone-text-${toneForRemaining(fivePct())}`}>
                            {Math.round(fivePct())}%
                            <Show when={quota().fiveHourResetLabel}>
                              {` (${quota().fiveHourResetLabel})`}
                            </Show>
                          </span>
                        </div>
                      </Show>
                      <Show when={hasWeek()}>
                        <div class="pill-tooltip-row">
                          <span>{copy.weeklyWindow}</span>
                          <span class={`tone-text-${toneForRemaining(weekPct())}`}>
                            {Math.round(weekPct())}%
                            <Show when={quota().weeklyResetLabel}>
                              {` (${quota().weeklyResetLabel})`}
                            </Show>
                          </span>
                        </div>
                      </Show>
                      <Show when={quota().modelBreakdown && quota().modelBreakdown!.length > 0}>
                        <div class="pill-tooltip-divider" />
                        <For each={quota().modelBreakdown}>
                          {(m) => (
                            <div class="pill-tooltip-row">
                              <span class="pill-tooltip-truncate">{m.label}</span>
                              <span class={`tone-text-${toneForRemaining(m.remainingPct)}`}>
                                {Math.round(clampPct(m.remainingPct))}%
                              </span>
                            </div>
                          )}
                        </For>
                      </Show>
                    </div>
                  </div>
                );
              }}
            </Show>

            {/* Context window ring pill */}
            <Show when={props.contextStatus}>
              {(ctx) => {
                const pct = () => contextUsagePct();
                return (
                  <div class="chat-composer-pill-wrap">
                    <span class="chat-composer-status-pill">
                      <svg
                        class="status-single-ring"
                        width="13"
                        height="13"
                        viewBox="0 0 16 16"
                        aria-hidden="true"
                      >
                        <circle class="ring-track" cx="8" cy="8" r="6" />
                        <circle
                          class={`ring-fill tone-${toneForUsage(pct())}`}
                          cx="8"
                          cy="8"
                          r="6"
                          stroke-dasharray={`${2 * Math.PI * 6}`}
                          stroke-dashoffset={`${ringDashOffset(6, pct())}`}
                        />
                      </svg>
                      <span class="status-pill-label">{copy.contextLabel}</span>
                      <span>
                        {formatCompactTokens(ctx().usedTokens)} /{" "}
                        {formatCompactTokens(ctx().limitTokens)}
                      </span>
                    </span>

                    <div class="chat-composer-pill-tooltip" role="tooltip">
                      <div class="pill-tooltip-title">
                        <Layers size={11} />
                        <span>{copy.contextPrefix}{Math.round(pct())}%)</span>
                      </div>
                      <div class="pill-tooltip-row">
                        <span>{copy.contextUsed}</span>
                        <span>
                          {ctx().usedTokens.toLocaleString()} / {ctx().limitTokens.toLocaleString()}
                        </span>
                      </div>
                      <Show when={ctx().tokenGroups && ctx().tokenGroups!.length > 0}>
                        <div class="pill-tooltip-divider" />
                        <For each={ctx().tokenGroups}>
                          {(grp) => {
                            const grpPct = () =>
                              ctx().limitTokens > 0
                                ? Math.min(100, (grp.tokens / ctx().limitTokens) * 100)
                                : 0;
                            return (
                              <div class="pill-tooltip-group">
                                <div class="pill-tooltip-row">
                                  <span>{grp.label}</span>
                                  <span>{formatCompactTokens(grp.tokens)}</span>
                                </div>
                                <div class="pill-tooltip-bar">
                                  <div
                                    class="pill-tooltip-bar-fill"
                                    style={{ width: `${Math.max(2, grpPct())}%` }}
                                  />
                                </div>
                              </div>
                            );
                          }}
                        </For>
                      </Show>
                    </div>
                  </div>
                );
              }}
            </Show>

            <Show when={props.cacheStatus || props.lsMemoryStatus}>
              <details class="chat-composer-secondary-status" onKeyDown={(event) => {
                if (event.key !== "Escape" || !event.currentTarget.open) return;
                event.preventDefault();
                event.stopPropagation();
                event.currentTarget.open = false;
                event.currentTarget.querySelector("summary")?.focus();
              }}>
                <summary class="chat-composer-status-pill is-clickable"
                  classList={{ "is-mem-high": (props.lsMemoryStatus?.rssBytes ?? 0) >= 1.5 * 1024 * 1024 * 1024 }}
                  title={copy.moreStatus} aria-label={copy.moreStatus}>
                  <MoreHorizontal size={15} />
                </summary>
                <div class="chat-composer-secondary-status-panel">
            <Show when={props.cacheStatus}>
              {(cache) => {
                const hitLabel = () => formatHitRate(cache().hitRate);
                const winMins = () => Math.max(1, Math.round(cacheWindowSec() / 60));
                const shortTime = () => {
                  const sec = cacheRemainingSec();
                  if (sec <= 0) return zh.shortTime;
                  const m = Math.floor(sec / 60);
                  const s = String(sec % 60).padStart(2, "0");
                  return `${m}:${s}`;
                };
                const ringDash = () => {
                  const circ = 2 * Math.PI * 5;
                  const pct = cacheRemainingPct() / 100;
                  return `${(circ * pct).toFixed(2)} ${circ.toFixed(2)}`;
                };
                const ringToneClass = () =>
                  cacheTone() === "hot"
                    ? "tone-ok"
                    : cacheTone() === "cooling"
                      ? "tone-warn"
                      : "tone-cold";
                return (
                  <div class="chat-composer-pill-wrap">
                    <span class={`chat-composer-status-pill is-secondary is-cache-${cacheTone()}`}>
                      <svg class="status-single-ring" width="13" height="13" viewBox="0 0 14 14" aria-hidden="true">
                        <circle class="ring-track" cx="7" cy="7" r="5" />
                        <Show when={cacheRemainingSec() > 0}>
                          <circle
                            class={`ring-fill ${ringToneClass()}`}
                            cx="7"
                            cy="7"
                            r="5"
                            stroke-dasharray={ringDash()}
                          />
                        </Show>
                      </svg>
                      <span class="status-pill-label">{copy.cacheLabel}</span>
                      <span>{shortTime()}</span>
                    </span>

                    <div class="chat-composer-pill-tooltip" role="tooltip">
                      <div class="pill-tooltip-head-row">
                        <div>
                          <div class="pill-tooltip-title">{zh.pillTooltipTitle}</div>
                          <div class="pill-tooltip-sub">
                            {cacheTone() === "hot"
                              ? zh.pillTooltipSub(hitLabel() ? ` (${hitLabel()})` : "")
                              : cacheTone() === "cooling"
                                ? zh.pillTooltipSub2(hitLabel() ? ` (${hitLabel()})` : "")
                                : copy.cooledCache}
                          </div>
                        </div>
                        <strong class="pill-tooltip-clock">
                          {cacheRemainingSec() > 0 ? formatCountdown(cacheRemainingSec()) : "00:00"}
                        </strong>
                      </div>
                      <div class="pill-tooltip-bar-track">
                        <div
                          class={`pill-tooltip-bar-fill is-cache-${cacheTone()}`}
                          style={{ width: `${cacheRemainingPct()}%` }}
                        />
                      </div>
                      <div class="pill-tooltip-row">
                        <span>{zh.span5}</span>
                        <span>{winMins()}{zh.span6}</span>
                      </div>
                      <Show when={hitLabel()}>
                        {(rate) => (
                          <div class="pill-tooltip-row">
                            <span>{copy.cacheHitRate}</span>
                            <span>{rate()}</span>
                          </div>
                        )}
                      </Show>
                      <Show
                        when={
                          cache().cachedTokens !== null &&
                          cache().cachedTokens !== undefined &&
                          cache().cachedTokens! > 0
                        }
                      >
                        <div class="pill-tooltip-row">
                          <span>{copy.cachedTokens}</span>
                          <span>{formatCompactTokens(cache().cachedTokens!)}</span>
                        </div>
                      </Show>
                      <div class="pill-tooltip-row">
                        <span>{zh.span7}</span>
                        <span>{cache().keepaliveEnabled ? zh.span8 : zh.span9}</span>
                      </div>
                    </div>
                  </div>
                );
              }}
            </Show>

            {/* LS Memory RSS pill */}
            <Show when={props.lsMemoryStatus}>
              {(mem) => {
                const isHigh = () => mem().rssBytes >= 1.5 * 1024 * 1024 * 1024;
                return (
                  <button
                    type="button"
                    class="chat-composer-status-pill is-secondary is-clickable"
                    classList={{ "is-mem-high": isHigh() }}
                    title={[
                      copy.lsMemory(formatMemoryBytes(mem().rssBytes)),
                      mem().pid ? `PID ${mem().pid}` : "",
                      copy.lsVersion(mem().version),
                      copy.diagnosticsHint,
                    ]
                      .filter(Boolean)
                      .join("  ")}
                    onClick={() => props.onOpenDiagnostics?.()}
                  >
                    <Cpu size={11} />
                    <span>{copy.lsMemory(formatMemoryBytes(mem().rssBytes))}</span>
                  </button>
                );
              }}
            </Show>
                </div>
              </details>
            </Show>
          </div>
        </Show>
      </div>
    </div>
  );
}
