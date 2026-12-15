import {
  AlertTriangle,
  ArrowUp,
  Check,
  Copy,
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
  Pencil,
  Slash,
  Sparkles,
  Square,
  Trash2,
  X,
} from "lucide-solid";
import {
  For,
  Show,
  createEffect,
  createMemo,
  createSignal,
  onCleanup,
  onMount,
  untrack,
  type JSX,
} from "solid-js";
import { Portal } from "solid-js/web";
import { chatComposer as copy } from "../locales/zh-CN";
import { CustomSelect, type SelectOption } from "./CustomSelect";
import "./ChatComposer.css";

export type ComposerModel = {
  id: string;
  label: string;
  supportsEffort?: boolean;
  defaultEffort?: ReasoningEffort;
};

export type ReasoningEffort = "low" | "medium" | "high" | "xhigh";

export type ComposerImageAttachment = {
  id: string;
  index: number;
  name: string;
  mimeType: string;
  base64: string;
  previewUrl: string;
};

export type PastedTextCapsule = {
  id: string;
  index: number;
  text: string;
  charCount: number;
  lineCount: number;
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
  createdAt?: number;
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
  hitRate?: number | null;
  cachedTokens?: number | null;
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
  text: string;
  rawText: string;
  images: ComposerImageAttachment[];
  pastedBlocks: PastedTextCapsule[];
  effort: ReasoningEffort;
};

export type ChatComposerProps = {
  value: string;
  onInput: (val: string) => void;
  onSend: () => void;
  onStop: () => void;
  disabled: boolean;
  canSend: boolean;
  pending: boolean;
  stopping: boolean;
  models: readonly ComposerModel[];
  selectedModel: string;
  onSelectModel: (id: string) => void;
  placeholder: string;
  inputAriaLabel: string;
  modelAriaLabel: string;
  loadingModelsLabel: string;
  sendLabel: string;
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
  pastedBlocks?: readonly PastedTextCapsule[];
  onPastedBlocksChange?: (blocks: PastedTextCapsule[]) => void;
  longPasteThreshold?: number;
  onSendPayload?: (payload: ComposerSendPayload) => void;

  mentionFiles?: readonly string[];
  slashCommands?: readonly SlashCommandItem[];
  onSelectSlashCommand?: (command: SlashCommandItem) => void;
  onSelectMentionFile?: (filePath: string) => void;

  selectedEffort?: ReasoningEffort | string;
  onSelectEffort?: (effort: ReasoningEffort) => void;
  showEffortPicker?: boolean;

  queuedMessages?: readonly QueuedMessage[];
  onEnqueueMessage?: (item: QueuedMessage) => void;
  onReorderQueue?: (next: QueuedMessage[]) => void;
  onUpdateQueuedMessage?: (id: string, text: string) => void;
  onRemoveQueuedMessage?: (id: string) => void;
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

const MIN_TEXTAREA_HEIGHT = 44;
const MAX_TEXTAREA_HEIGHT = 200;
const DEFAULT_LONG_PASTE_THRESHOLD = 2000;
const EFFORT_STORAGE_KEY = "ag.composer.effortByModel.v1";
const MAX_AUTOCOMPLETE_ITEMS = 12;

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
  | { kind: "mention"; path: string; isDir: boolean; baseName: string; dirName: string }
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

function loadEffortMap(): Record<string, ReasoningEffort> {
  if (typeof window === "undefined") return {};
  try {
    const raw = window.localStorage.getItem(EFFORT_STORAGE_KEY);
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

function saveEffortForModel(modelId: string, effort: ReasoningEffort): void {
  if (typeof window === "undefined" || !modelId) return;
  try {
    const map = loadEffortMap();
    map[modelId] = effort;
    window.localStorage.setItem(EFFORT_STORAGE_KEY, JSON.stringify(map));
  } catch {
    // Ignore storage quota or private mode failures
  }
}

function reindexImages(list: readonly ComposerImageAttachment[]): ComposerImageAttachment[] {
  return list.map((item, idx) => ({ ...item, index: idx + 1 }));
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

async function copyText(text: string): Promise<boolean> {
  try {
    if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fallback below
  }
  try {
    const area = document.createElement("textarea");
    area.value = text;
    area.setAttribute("readonly", "");
    area.style.position = "fixed";
    area.style.top = "-9999px";
    area.style.opacity = "0";
    document.body.appendChild(area);
    area.select();
    const ok = document.execCommand("copy");
    document.body.removeChild(area);
    return ok;
  } catch {
    return false;
  }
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

function composeFinalText(raw: string, pastes: readonly PastedTextCapsule[]): string {
  if (pastes.length === 0) return raw;
  const pasteBody = pastes.map((p) => p.text).join("\n\n");
  if (!raw.trim()) return pasteBody;
  return `${raw.trimEnd()}\n\n${pasteBody}`;
}

export function ChatComposer(props: ChatComposerProps): JSX.Element {
  let editorEl: HTMLDivElement | undefined;
  let fileInputEl: HTMLInputElement | undefined;
  let powerTriggerRef: HTMLButtonElement | undefined;
  let powerPopoverRef: HTMLDivElement | undefined;
  let dragDepth = 0;
  let isComposing = false;
  let lastSyncedText = "";
  let lastSyncedImgSig = "";
  let savedRange: Range | null = null;

  // Local fallbacks for uncontrolled usage
  const [localImages, setLocalImages] = createSignal<ComposerImageAttachment[]>([]);
  const [localPastes, setLocalPastes] = createSignal<PastedTextCapsule[]>([]);
  const [localQueue, setLocalQueue] = createSignal<QueuedMessage[]>([]);
  const [localEffort, setLocalEffort] = createSignal<ReasoningEffort>("medium");

  // UI interaction state
  const [draggingFiles, setDraggingFiles] = createSignal(false);
  const [hoveredInlineImg, setHoveredInlineImg] = createSignal<{
    img: ComposerImageAttachment;
    left: number;
    top: number;
  } | null>(null);
  const [isEditorEmpty, setIsEditorEmpty] = createSignal(true);
  const [editingPasteId, setEditingPasteId] = createSignal<string | null>(null);
  const [pasteModalDraft, setPasteModalDraft] = createSignal("");

  // Autocomplete state
  const [caretPos, setCaretPos] = createSignal(0);
  const [acDismissed, setAcDismissed] = createSignal(false);
  const [acIndex, setAcIndex] = createSignal(0);

  // PowerSlider popover state
  const [powerOpen, setPowerOpen] = createSignal(false);
  const [powerPos, setPowerPos] = createSignal<{ left: number; bottom: number } | null>(null);

  // Queue drag & inline edit state
  const [dragQueueIndex, setDragQueueIndex] = createSignal<number | null>(null);
  const [dragOverQueueIndex, setDragOverQueueIndex] = createSignal<number | null>(null);
  const [editingQueueId, setEditingQueueId] = createSignal<string | null>(null);
  const [editingQueueText, setEditingQueueText] = createSignal("");

  // Cache timer & stall copy state
  const [nowMs, setNowMs] = createSignal(Date.now());
  const [stallCopied, setStallCopied] = createSignal(false);
  let stallCopyTimer: ReturnType<typeof setTimeout> | undefined;

  const activeImages = createMemo<readonly ComposerImageAttachment[]>(() =>
    props.images !== undefined ? props.images : localImages(),
  );
  const activePastes = createMemo<readonly PastedTextCapsule[]>(() =>
    props.pastedBlocks !== undefined ? props.pastedBlocks : localPastes(),
  );
  const activeQueue = createMemo<readonly QueuedMessage[]>(() =>
    props.queuedMessages !== undefined ? props.queuedMessages : localQueue(),
  );
  const effectiveEffort = createMemo<ReasoningEffort>(() =>
    props.selectedEffort !== undefined ? normalizeEffort(props.selectedEffort) : localEffort(),
  );

  const modelOptions = createMemo<SelectOption[]>(() =>
    props.models.map((m) => ({
      value: m.id,
      label: m.label,
    })),
  );

  const currentModel = createMemo(() =>
    props.models.find((m) => m.id === props.selectedModel),
  );

  const currentEffortMeta = createMemo(
    () => EFFORT_LEVELS.find((e) => e.id === effectiveEffort()) ?? EFFORT_LEVELS[1],
  );

  const longPasteThreshold = () => props.longPasteThreshold ?? DEFAULT_LONG_PASTE_THRESHOLD;

  const hasAttachments = createMemo(
    () => activeImages().length > 0 || activePastes().length > 0,
  );

  const hasDraftOrAttachments = createMemo(
    () => Boolean(props.value.trim()) || hasAttachments(),
  );

  const effectiveCanSend = createMemo(
    () => !props.disabled && (props.canSend || (hasAttachments() && !props.pending)),
  );

  const canQueueNow = createMemo(
    () => !props.disabled && props.pending && hasDraftOrAttachments(),
  );

  // Sync persisted effort per model whenever selectedModel changes
  let prevModelId: string | undefined;
  createEffect(() => {
    const modelId = props.selectedModel;
    if (!modelId) return;
    const isModelSwitch = prevModelId !== undefined && prevModelId !== modelId;
    prevModelId = modelId;
    const stored = loadEffortMap()[modelId];
    const fallback = untrack(() => currentModel()?.defaultEffort) ?? "medium";
    const resolved = stored ?? fallback;
    setLocalEffort(resolved);
    if (props.onSelectEffort && (stored !== undefined || isModelSwitch)) {
      const currentExternal = untrack(() => props.selectedEffort);
      if (currentExternal !== resolved) {
        props.onSelectEffort(resolved);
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

  onCleanup(() => {
    if (stallCopyTimer !== undefined) clearTimeout(stallCopyTimer);
  });

  function updateImages(next: ComposerImageAttachment[]) {
    const indexed = reindexImages(next);
    if (props.images === undefined) {
      setLocalImages(indexed);
    }
    props.onImagesChange?.(indexed);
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
    setLocalEffort(effort);
    if (props.selectedModel) {
      saveEffortForModel(props.selectedModel, effort);
    }
    props.onSelectEffort?.(effort);
  }

  function imageListSignature(list: readonly ComposerImageAttachment[]): string {
    return list.map((img) => `${img.id}:${img.index}`).join("|");
  }

  function syncEditorHeight() {
    if (!editorEl) return;
    editorEl.style.height = "auto";
    const scrollH = editorEl.scrollHeight;
    const clamped = Math.max(MIN_TEXTAREA_HEIGHT, Math.min(scrollH, MAX_TEXTAREA_HEIGHT));
    editorEl.style.height = `${clamped}px`;
    editorEl.style.overflowY = scrollH > MAX_TEXTAREA_HEIGHT ? "auto" : "hidden";
  }

  function serializeEditor(root: HTMLElement): { text: string; presentIds: Set<string> } {
    const presentIds = new Set<string>();
    const walk = (node: Node): string => {
      if (node.nodeType === Node.TEXT_NODE) {
        return (node.textContent ?? "").replace(/\u200b/g, "");
      }
      if (node.nodeType !== Node.ELEMENT_NODE) return "";
      const el = node as HTMLElement;
      const imgId = el.dataset.inlineImgId;
      if (imgId) {
        presentIds.add(imgId);
        const idx = el.dataset.inlineImgIndex || "1";
        return `[Image #${idx}]`;
      }
      if (el.tagName === "BR") {
        return "\n";
      }
      let out = "";
      const children = Array.from(el.childNodes);
      for (let i = 0; i < children.length; i++) {
        const child = children[i];
        const isBlock =
          child.nodeType === Node.ELEMENT_NODE &&
          (child.nodeName === "DIV" || child.nodeName === "P");
        if (isBlock && out.length > 0 && !out.endsWith("\n")) {
          out += "\n";
        }
        out += walk(child);
      }
      return out;
    };
    let text = walk(root);
    // Strip single trailing browser sentinel newline when editor otherwise ends on a blank line
    if (text === "\n" && presentIds.size === 0) {
      text = "";
    }
    return { text, presentIds };
  }

  function getEditorCaretOffset(root: HTMLElement): number {
    const sel = window.getSelection();
    if (!sel || sel.rangeCount === 0) return lastSyncedText.length;
    const range = sel.getRangeAt(0);
    if (!root.contains(range.endContainer)) return lastSyncedText.length;

    let offset = 0;
    let found = false;
    const visit = (node: Node) => {
      if (found) return;
      if (node === range.endContainer) {
        if (node.nodeType === Node.TEXT_NODE) {
          offset += (node.textContent ?? "").slice(0, range.endOffset).replace(/\u200b/g, "").length;
        } else {
          const children = Array.from(node.childNodes);
          for (let i = 0; i < Math.min(range.endOffset, children.length); i++) {
            const child = children[i];
            if (child.nodeType === Node.TEXT_NODE) {
              offset += (child.textContent ?? "").replace(/\u200b/g, "").length;
            } else if (child.nodeType === Node.ELEMENT_NODE) {
              const el = child as HTMLElement;
              if (el.dataset.inlineImgId) {
                offset += `[Image #${el.dataset.inlineImgIndex || "1"}]`.length;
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
        if (el.dataset.inlineImgId) {
          offset += `[Image #${el.dataset.inlineImgIndex || "1"}]`.length;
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

  function setEditorCaretOffset(root: HTMLElement, targetOffset: number) {
    const sel = window.getSelection();
    if (!sel) return;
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
          if (remaining <= text.length) {
            range.setStart(child, remaining);
            range.collapse(true);
            placed = true;
            return;
          }
          remaining -= text.length;
        } else if (child.nodeType === Node.ELEMENT_NODE) {
          const el = child as HTMLElement;
          if (el.dataset.inlineImgId) {
            const tokenLen = `[Image #${el.dataset.inlineImgIndex || "1"}]`.length;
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
      setHoveredInlineImg(null);
      chip.remove();
      syncFromEditor();
      editorEl?.focus();
    });

    chip.addEventListener("mouseenter", () => {
      const rect = chip.getBoundingClientRect();
      const left = Math.max(12, Math.min(rect.left, window.innerWidth - 260));
      const top = Math.max(12, rect.top - 10);
      setHoveredInlineImg({ img, left, top });
    });
    chip.addEventListener("mouseleave", () => {
      if (hoveredInlineImg()?.img.id === img.id) {
        setHoveredInlineImg(null);
      }
    });

    chip.append(thumb, label, del);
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
  ) {
    const frag = document.createDocumentFragment();
    const imgByIndex = new Map<number, ComposerImageAttachment>();
    for (const img of images) {
      imgByIndex.set(img.index, img);
    }
    const usedIds = new Set<string>();
    const tokenRe = /\[Image #(\d+)\]/g;
    let lastPos = 0;
    let match: RegExpExecArray | null;
    while ((match = tokenRe.exec(text)) !== null) {
      if (match.index > lastPos) {
        appendTextNodesWithBreaks(frag, text.slice(lastPos, match.index));
      }
      const num = Number.parseInt(match[1], 10);
      const matched = imgByIndex.get(num);
      if (matched) {
        usedIds.add(matched.id);
        frag.appendChild(createInlineImageChipEl(matched));
      } else {
        appendTextNodesWithBreaks(frag, match[0]);
      }
      lastPos = match.index + match[0].length;
    }
    if (lastPos < text.length) {
      appendTextNodesWithBreaks(frag, text.slice(lastPos));
    }

    // Ensure any externally attached images without inline markers still appear inside the box
    const unplaced = images.filter((img) => !usedIds.has(img.id));
    if (unplaced.length > 0) {
      if (text.length > 0 && !text.endsWith(" ") && !text.endsWith("\n")) {
        frag.appendChild(document.createTextNode(" "));
      }
      for (const img of unplaced) {
        frag.appendChild(createInlineImageChipEl(img));
        frag.appendChild(document.createTextNode(" "));
      }
    }

    root.replaceChildren(frag);
    const { text: serialized } = serializeEditor(root);
    lastSyncedText = serialized;
    lastSyncedImgSig = imageListSignature(images);
    setIsEditorEmpty(serialized.length === 0 && images.length === 0);
    syncEditorHeight();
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

  function syncFromEditor() {
    if (!editorEl) return;
    const { presentIds } = serializeEditor(editorEl);
    const currentImages = activeImages();
    const surviving = currentImages.filter((img) => presentIds.has(img.id));
    let finalImages = currentImages;
    if (surviving.length !== currentImages.length) {
      const reindexed = reindexImages(surviving);
      finalImages = reindexed;
      reindexInlineChipsInDom(editorEl, reindexed);
      lastSyncedImgSig = imageListSignature(reindexed);
      if (props.images === undefined) {
        setLocalImages(reindexed);
      }
      props.onImagesChange?.(reindexed);
      if (hoveredInlineImg() && !presentIds.has(hoveredInlineImg()!.img.id)) {
        setHoveredInlineImg(null);
      }
    }

    const { text } = serializeEditor(editorEl);
    lastSyncedText = text;
    setIsEditorEmpty(text.length === 0 && finalImages.length === 0);
    setAcDismissed(false);
    setCaretPos(getEditorCaretOffset(editorEl));
    saveCurrentSelection();
    props.onInput(text);
    syncEditorHeight();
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
    if (editorEl) {
      renderEditorFromState(editorEl, props.value ?? "", activeImages());
    }
  });

  createEffect(() => {
    const val = props.value ?? "";
    const imgs = activeImages();
    const sig = imageListSignature(imgs);
    if (!editorEl || isComposing) return;
    if (val !== lastSyncedText || sig !== lastSyncedImgSig) {
      const hadFocus = document.activeElement === editorEl;
      renderEditorFromState(editorEl, val, imgs);
      if (hadFocus) {
        setEditorCaretOffset(editorEl, val.length);
      }
    }
  });

  // ---------------------------------------------------------------------------
  // Image attachments (paste, drag-and-drop, file picker) -> inline inside editor
  // ---------------------------------------------------------------------------
  async function ingestImageFiles(files: readonly File[]) {
    const imageFiles = files.filter((f) => f.type.startsWith("image/"));
    if (imageFiles.length === 0) return;

    const existing = [...activeImages()];
    const added: ComposerImageAttachment[] = [];
    for (const file of imageFiles) {
      try {
        const dataUrl = await readFileAsDataUrl(file);
        const commaIdx = dataUrl.indexOf(",");
        const base64 = commaIdx >= 0 ? dataUrl.slice(commaIdx + 1) : dataUrl;
        added.push({
          id: uid("img"),
          index: existing.length + added.length + 1,
          name: file.name || `image-${Date.now()}.png`,
          mimeType: file.type || "image/png",
          base64,
          previewUrl: dataUrl,
        });
      } catch {
        // Ignore unreadable image file
      }
    }
    if (added.length === 0) return;

    const nextImages = reindexImages([...existing, ...added]);
    const addedReindexed = nextImages.slice(existing.length);

    if (editorEl) {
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
      let lastNode: Node | null = null;
      for (const img of addedReindexed) {
        const chip = createInlineImageChipEl(img);
        const spacer = document.createTextNode(" ");
        frag.appendChild(chip);
        frag.appendChild(spacer);
        lastNode = spacer;
      }
      range.insertNode(frag);
      if (lastNode && sel) {
        const nextRange = document.createRange();
        nextRange.setStartAfter(lastNode);
        nextRange.collapse(true);
        sel.removeAllRanges();
        sel.addRange(nextRange);
        savedRange = nextRange.cloneRange();
      }

      lastSyncedImgSig = imageListSignature(nextImages);
      if (props.images === undefined) {
        setLocalImages(nextImages);
      }
      props.onImagesChange?.(nextImages);
      const { text } = serializeEditor(editorEl);
      lastSyncedText = text;
      setIsEditorEmpty(text.length === 0 && nextImages.length === 0);
      setCaretPos(getEditorCaretOffset(editorEl));
      props.onInput(text);
      syncEditorHeight();
      return;
    }

    updateImages(nextImages);
  }

  function handlePaste(event: ClipboardEvent) {
    if (props.disabled) return;
    const cd = event.clipboardData;
    if (!cd) return;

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
    if (pastedText.length > longPasteThreshold()) {
      const lineCount = pastedText.split(/\r?\n/).length;
      const capsule: PastedTextCapsule = {
        id: uid("paste"),
        index: activePastes().length + 1,
        text: pastedText,
        charCount: pastedText.length,
        lineCount,
      };
      updatePastes([...activePastes(), capsule]);
      return;
    }
    insertPlainTextAtCaret(pastedText);
  }

  function handleDragEnter(event: DragEvent) {
    if (props.disabled) return;
    if (!event.dataTransfer?.types?.includes("Files")) return;
    event.preventDefault();
    dragDepth += 1;
    setDraggingFiles(true);
  }

  function handleDragOver(event: DragEvent) {
    if (props.disabled) return;
    if (!event.dataTransfer?.types?.includes("Files")) return;
    event.preventDefault();
    if (event.dataTransfer) {
      event.dataTransfer.dropEffect = "copy";
    }
  }

  function handleDragLeave(event: DragEvent) {
    if (!draggingFiles()) return;
    event.preventDefault();
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0) {
      setDraggingFiles(false);
    }
  }

  function handleDrop(event: DragEvent) {
    if (!draggingFiles() && !event.dataTransfer?.files?.length) return;
    const files = Array.from(event.dataTransfer?.files ?? []).filter((f) =>
      f.type.startsWith("image/"),
    );
    dragDepth = 0;
    setDraggingFiles(false);
    if (files.length === 0) return;
    event.preventDefault();
    event.stopPropagation();
    void ingestImageFiles(files);
  }

  // ---------------------------------------------------------------------------
  // Long-paste capsule modal actions
  // ---------------------------------------------------------------------------
  const editingPaste = createMemo(() => {
    const id = editingPasteId();
    return id ? activePastes().find((p) => p.id === id) ?? null : null;
  });

  function openPasteModal(capsule: PastedTextCapsule) {
    setEditingPasteId(capsule.id);
    setPasteModalDraft(capsule.text);
  }

  function closePasteModal() {
    setEditingPasteId(null);
    setPasteModalDraft("");
  }

  function savePasteModal() {
    const id = editingPasteId();
    if (!id) return;
    const nextText = pasteModalDraft();
    if (!nextText.trim()) {
      removePaste(id);
      closePasteModal();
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
    updatePastes(nextList);
    closePasteModal();
  }

  function expandPasteToTextarea(id: string) {
    const target = activePastes().find((p) => p.id === id);
    if (!target) return;
    const textToInsert = editingPasteId() === id ? pasteModalDraft() : target.text;
    const current = props.value;
    const merged = current
      ? `${current}${current.endsWith("\n") ? "" : "\n"}${textToInsert}`
      : textToInsert;
    props.onInput(merged);
    removePaste(id);
    closePasteModal();
    requestAnimationFrame(() => {
      if (editorEl) {
        editorEl.focus();
        setEditorCaretOffset(editorEl, merged.length);
        syncEditorHeight();
      }
    });
  }

  function removePaste(id: string) {
    updatePastes(activePastes().filter((p) => p.id !== id));
    if (editingPasteId() === id) closePasteModal();
  }

  // Close paste modal on Escape
  createEffect(() => {
    if (!editingPasteId() || typeof window === "undefined") return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        closePasteModal();
      }
    };
    window.addEventListener("keydown", onKey);
    onCleanup(() => window.removeEventListener("keydown", onKey));
  });

  // ---------------------------------------------------------------------------
  // @ Mention & / Slash Command Autocomplete
  // ---------------------------------------------------------------------------
  const effectiveSlashCommands = createMemo<readonly SlashCommandItem[]>(() =>
    props.slashCommands && props.slashCommands.length > 0
      ? props.slashCommands
      : DEFAULT_SLASH_COMMANDS,
  );

  const autocompleteState = createMemo<AutocompleteState | null>(() => {
    if (acDismissed() || props.disabled) return null;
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

    // @ mention preceded by start or whitespace
    const mentionMatch = before.match(/(?:^|\s)@([^\s@]*)$/);
    if (mentionMatch && (props.mentionFiles?.length ?? 0) > 0) {
      const tokenLen = mentionMatch[1].length + 1; // "@" + query
      return {
        kind: "mention",
        query: mentionMatch[1],
        replaceStart: pos - tokenLen,
        replaceEnd: pos,
      };
    }

    return null;
  });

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
    const files = props.mentionFiles ?? [];
    const scored: { opt: AutocompleteOption; score: number }[] = [];
    for (const rawPath of files) {
      const isDir = rawPath.endsWith("/") || rawPath.endsWith("\\");
      const trimmed = rawPath.replace(/[\\/]+$/, "");
      const slashIdx = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
      const baseName = slashIdx >= 0 ? trimmed.slice(slashIdx + 1) : trimmed;
      const dirName = slashIdx >= 0 ? trimmed.slice(0, slashIdx) : "";
      const lowerFull = rawPath.toLowerCase();
      const lowerBase = baseName.toLowerCase();

      let score = 0;
      if (!q) {
        score = isDir ? 10 : 20;
      } else if (lowerBase.startsWith(q)) {
        score = 100 - lowerBase.length * 0.01;
      } else if (lowerBase.includes(q)) {
        score = 70 - lowerBase.indexOf(q) * 0.1;
      } else if (lowerFull.includes(q)) {
        score = 40 - lowerFull.indexOf(q) * 0.05;
      } else {
        continue;
      }

      scored.push({
        score,
        opt: {
          kind: "mention",
          path: rawPath,
          isDir,
          baseName: baseName || rawPath,
          dirName,
        },
      });
    }
    scored.sort((a, b) => b.score - a.score);
    return scored.slice(0, MAX_AUTOCOMPLETE_ITEMS).map((s) => s.opt);
  });

  const autocompleteVisible = createMemo(
    () => Boolean(autocompleteState()) && autocompleteOptions().length > 0,
  );

  createEffect(() => {
    const len = autocompleteOptions().length;
    if (len === 0) {
      setAcIndex(0);
    } else if (acIndex() >= len) {
      setAcIndex(0);
    }
  });

  function applyAutocompleteOption(option: AutocompleteOption) {
    const state = autocompleteState();
    if (!state) return;

    const text = props.value ?? "";
    const insertion =
      option.kind === "slash" ? `${option.displayName} ` : `@${option.path} `;
    const nextVal =
      text.slice(0, state.replaceStart) + insertion + text.slice(state.replaceEnd);
    const nextCaret = state.replaceStart + insertion.length;

    props.onInput(nextVal);
    setCaretPos(nextCaret);
    setAcDismissed(true);

    if (option.kind === "slash") {
      props.onSelectSlashCommand?.(option.item);
    } else {
      props.onSelectMentionFile?.(option.path);
    }

    requestAnimationFrame(() => {
      if (editorEl) {
        editorEl.focus();
        setEditorCaretOffset(editorEl, nextCaret);
        syncEditorHeight();
      }
    });
  }

  function syncCaret() {
    if (!editorEl) return;
    saveCurrentSelection();
    setCaretPos(getEditorCaretOffset(editorEl));
  }

  // ---------------------------------------------------------------------------
  // PowerSlider Popover positioning & outside click handling
  // ---------------------------------------------------------------------------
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
    updatePowerPosition();
    setPowerOpen(true);
  }

  createEffect(() => {
    if (!powerOpen() || typeof window === "undefined") return;
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (!target) return;
      if (powerTriggerRef?.contains(target) || powerPopoverRef?.contains(target)) return;
      setPowerOpen(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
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

  // ---------------------------------------------------------------------------
  // Send & Queue actions
  // ---------------------------------------------------------------------------
  function enqueueCurrentDraft() {
    if (!canQueueNow()) return;
    const finalText = composeFinalText(props.value, activePastes()).trim();
    const imgs = [...activeImages()];
    if (!finalText && imgs.length === 0) return;

    const item: QueuedMessage = {
      id: uid("queue"),
      text: finalText,
      images: imgs.length > 0 ? imgs : undefined,
      createdAt: Date.now(),
    };

    if (props.queuedMessages === undefined) {
      setLocalQueue((prev) => [...prev, item]);
    }
    props.onEnqueueMessage?.(item);
    props.onInput("");
    if (activeImages().length > 0) updateImages([]);
    if (activePastes().length > 0) updatePastes([]);
    setAcDismissed(false);
    requestAnimationFrame(() => syncEditorHeight());
  }

  function performSend() {
    if (props.disabled) return;
    if (props.pending) {
      enqueueCurrentDraft();
      return;
    }
    if (!effectiveCanSend()) return;

    const rawText = props.value;
    const pastes = [...activePastes()];
    const images = [...activeImages()];
    const mergedText = composeFinalText(rawText, pastes);

    if (props.onSendPayload) {
      props.onSendPayload({
        text: mergedText,
        rawText,
        images,
        pastedBlocks: pastes,
        effort: effectiveEffort(),
      });
      if (props.images === undefined && images.length > 0) setLocalImages([]);
      if (props.pastedBlocks === undefined && pastes.length > 0) setLocalPastes([]);
      return;
    }

    if (pastes.length > 0) {
      props.onInput(mergedText);
      updatePastes([]);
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

  function handleKeyDown(event: KeyboardEvent) {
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
      if (event.key === "Enter" || event.key === "Tab") {
        event.preventDefault();
        const chosen = opts[acIndex()];
        if (chosen) applyAutocompleteOption(chosen);
        return;
      }
      if (event.key === "Escape") {
        event.preventDefault();
        setAcDismissed(true);
        return;
      }
    }

    if ((event.key === "Backspace" || event.key === "Delete") && editorEl) {
      const sel = window.getSelection();
      if (sel && sel.rangeCount > 0 && sel.isCollapsed) {
        const range = sel.getRangeAt(0);
        let targetChip: HTMLElement | null = null;
        if (range.startContainer === editorEl) {
          const idx = event.key === "Backspace" ? range.startOffset - 1 : range.startOffset;
          const candidate = editorEl.childNodes[idx];
          if (candidate instanceof HTMLElement && candidate.dataset.inlineImgId) {
            targetChip = candidate;
          }
        } else if (range.startContainer.nodeType === Node.TEXT_NODE) {
          const textNode = range.startContainer;
          if (event.key === "Backspace" && range.startOffset === 0) {
            const prev = textNode.previousSibling;
            if (prev instanceof HTMLElement && prev.dataset.inlineImgId) {
              targetChip = prev;
            }
          } else if (
            event.key === "Delete" &&
            range.startOffset === (textNode.textContent?.length ?? 0)
          ) {
            const next = textNode.nextSibling;
            if (next instanceof HTMLElement && next.dataset.inlineImgId) {
              targetChip = next;
            }
          }
        }
        if (targetChip) {
          event.preventDefault();
          targetChip.remove();
          syncFromEditor();
          return;
        }
      }
    }

    if (event.key === "Enter" && event.shiftKey && !event.isComposing && event.keyCode !== 229) {
      event.preventDefault();
      insertPlainTextAtCaret("\n");
      return;
    }

    if (event.key === "Enter" && !event.shiftKey && !event.isComposing && event.keyCode !== 229) {
      event.preventDefault();
      performSend();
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
    setEditingQueueId(item.id);
    setEditingQueueText(item.text);
  }

  function commitEditQueueItem(id: string) {
    const nextText = editingQueueText().trim();
    setEditingQueueId(null);
    if (!nextText) {
      removeQueueItem(id);
      return;
    }
    if (props.queuedMessages === undefined) {
      setLocalQueue((prev) => prev.map((it) => (it.id === id ? { ...it, text: nextText } : it)));
    }
    props.onUpdateQueuedMessage?.(id, nextText);
  }

  function removeQueueItem(id: string) {
    if (editingQueueId() === id) setEditingQueueId(null);
    if (props.queuedMessages === undefined) {
      setLocalQueue((prev) => prev.filter((it) => it.id !== id));
    }
    props.onRemoveQueuedMessage?.(id);
  }

  function clearAllQueue() {
    setEditingQueueId(null);
    if (props.queuedMessages === undefined) {
      setLocalQueue([]);
    }
    props.onClearQueue?.();
  }

  // ---------------------------------------------------------------------------
  // Status Pill derived computations
  // ---------------------------------------------------------------------------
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

  const cacheRemainingSec = createMemo(() => {
    const exp = props.cacheStatus?.expiresAtMs;
    if (!exp) return 0;
    return Math.max(0, Math.ceil((exp - nowMs()) / 1000));
  });

  const cacheTone = createMemo<"hot" | "cooling" | "cold">(() => {
    const sec = cacheRemainingSec();
    if (sec > 120) return "hot";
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
    () => props.showEffortPicker !== false && (props.models.length > 0 || Boolean(props.onSelectEffort)),
  );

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
              <span>{stallCopied() ? copy.copied : copy.copyDiagnostic}</span>
            </button>
          </div>
        )}
      </Show>

      {/* Send queue strip */}
      <Show when={activeQueue().length > 0}>
        <div class="chat-composer-queue" aria-label={copy.queueLabel}>
          <div class="chat-composer-queue-header">
            <span class="chat-composer-queue-title">
              <ListPlus size={12} />
              <span>{copy.queueTitleStart}{activeQueue().length})</span>
            </span>
            <span class="chat-composer-queue-hint">{copy.queueHint}</span>
            <button
              type="button"
              class="chat-composer-queue-clear"
              onClick={clearAllQueue}
              title={copy.clearQueue}
            >
              {copy.clear}
            </button>
          </div>
          <div class="chat-composer-queue-list">
            <For each={activeQueue()}>
              {(item, idx) => {
                const isEditing = () => editingQueueId() === item.id;
                return (
                  <div
                    class="chat-composer-queue-item"
                    classList={{
                      "is-dragging": dragQueueIndex() === idx(),
                      "is-drag-over":
                        dragOverQueueIndex() === idx() && dragQueueIndex() !== idx(),
                    }}
                    draggable={!isEditing()}
                    onDragStart={(e) => {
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
                    <Show
                      when={isEditing()}
                      fallback={
                        <div class="chat-composer-queue-content">
                          <span class="chat-composer-queue-text" title={item.text}>
                            {item.text || copy.imagesOnly}
                          </span>
                          <Show when={item.images && item.images.length > 0}>
                            <span class="chat-composer-queue-img-tag">
                              {item.images!.length}{copy.imageCountSuffix}
                            </span>
                          </Show>
                        </div>
                      }
                    >
                      <input
                        type="text"
                        class="chat-composer-queue-edit-input"
                        value={editingQueueText()}
                        onInput={(e) => setEditingQueueText(e.currentTarget.value)}
                        onKeyDown={(e) => {
                          if (e.key === "Enter") {
                            e.preventDefault();
                            commitEditQueueItem(item.id);
                          } else if (e.key === "Escape") {
                            e.preventDefault();
                            setEditingQueueId(null);
                          }
                        }}
                        autofocus
                      />
                    </Show>
                    <div class="chat-composer-queue-actions">
                      <Show
                        when={isEditing()}
                        fallback={
                          <button
                            type="button"
                            class="chat-composer-queue-icon-btn"
                            title={copy.editQueued}
                            aria-label={copy.editQueued}
                            onClick={() => startEditQueueItem(item)}
                          >
                            <Pencil size={11} />
                          </button>
                        }
                      >
                        <button
                          type="button"
                          class="chat-composer-queue-icon-btn is-confirm"
                          title={copy.saveChanges}
                          aria-label={copy.saveChanges}
                          onClick={() => commitEditQueueItem(item.id)}
                        >
                          <Check size={12} />
                        </button>
                      </Show>
                      <button
                        type="button"
                        class="chat-composer-queue-icon-btn is-danger"
                        title={copy.removeQueued}
                        aria-label={copy.removeQueued}
                        onClick={() => removeQueueItem(item.id)}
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

      {/* Docked reply suggestion capsules right above the composer card */}
      <Show when={!props.pending && (props.replySuggestions?.length ?? 0) > 0}>
        <div class="chat-composer-reply-chips" role="group" aria-label={copy.followUps}>
          <For each={props.replySuggestions ?? []}>
            {(suggestion) => (
              <button
                type="button"
                class="chat-composer-reply-chip"
                title={copy.followUpHint(suggestion)}
                disabled={props.disabled}
                onClick={(event) => {
                  const mode = event.shiftKey ? "fill" : "send";
                  props.onSelectReplySuggestion?.(suggestion, mode);
                }}
              >
                <span>{suggestion}</span>
              </button>
            )}
          </For>
        </div>
      </Show>

      {/* Main composer card */}
      <form
        class="chat-composer-card"
        classList={{
          "is-disabled": props.disabled,
          "is-pending": props.pending,
          "is-dragging-files": draggingFiles(),
        }}
        onSubmit={handleSubmit}
        onDragEnter={handleDragEnter}
        onDragOver={handleDragOver}
        onDragLeave={handleDragLeave}
        onDrop={handleDrop}
      >
        {/* Drag-and-drop overlay */}
        <Show when={draggingFiles()}>
          <div class="chat-composer-drop-overlay" aria-hidden="true">
            <ImagePlus size={18} />
            <span>{copy.dropImage}</span>
          </div>
        </Show>

        {/* @ Mention & / Slash command autocomplete popup */}
        <Show when={autocompleteVisible()}>
          <div
            class="chat-composer-ac-popup"
            role="listbox"
            aria-label={
              autocompleteState()?.kind === "slash" ? copy.slashCommand : copy.mentionFile
            }
          >
            <div class="chat-composer-ac-header">
              <span>
                {autocompleteState()?.kind === "slash"
                  ? copy.slashInstructions
                  : copy.mentionInstructions}
              </span>
            </div>
            <div class="chat-composer-ac-list">
              <For each={autocompleteOptions()}>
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
                      {copy.pasteSummaryStart}{capsule.charCount}{copy.charactersBetween}{capsule.lineCount}{copy.linesEnd}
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
            props.pending ? copy.queuePlaceholder : props.placeholder
          }
          onCompositionStart={() => {
            isComposing = true;
          }}
          onCompositionEnd={() => {
            isComposing = false;
            syncFromEditor();
          }}
          onInput={() => {
            if (isComposing) return;
            syncFromEditor();
          }}
          onClick={syncCaret}
          onBlur={saveCurrentSelection}
          onKeyUp={(e) => {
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

            <CustomSelect
              class="chat-composer-model-select"
              placement="up"
              compact
              leadingIcon={<Sparkles size={13} />}
              ariaLabel={props.modelAriaLabel}
              placeholder={props.loadingModelsLabel}
              disabled={props.models.length === 0}
              value={props.selectedModel}
              options={modelOptions()}
              onChange={(id) => props.onSelectModel(id)}
            />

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
          </div>

          <div class="chat-composer-right">
            <Show
              when={props.pending}
              fallback={
                <button
                  type="submit"
                  class="chat-composer-send"
                  title={props.sendLabel}
                  aria-label={props.sendLabel}
                  disabled={!effectiveCanSend()}
                >
                  <ArrowUp size={16} strokeWidth={2.25} />
                </button>
              }
            >
              <Show when={canQueueNow()}>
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

      {/* PowerSlider two-stage popover */}
      <Show when={powerOpen() && powerPos()}>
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
                  {currentModel()?.label ?? (props.selectedModel || copy.currentModel)}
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
                    if (picked) selectEffort(picked.id);
                  }}
                />

                <div class="chat-composer-power-segments" role="radiogroup" aria-label={copy.effortLevel}>
                  <For each={EFFORT_LEVELS}>
                    {(lvl) => (
                      <button
                        type="button"
                        role="radio"
                        aria-checked={effectiveEffort() === lvl.id}
                        class="chat-composer-power-seg"
                        classList={{ "is-selected": effectiveEffort() === lvl.id }}
                        onClick={() => selectEffort(lvl.id)}
                      >
                        {lvl.label}
                      </button>
                    )}
                  </For>
                </div>

                <p class="chat-composer-power-desc">{currentEffortMeta().desc}</p>
              </div>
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
              >
                <div class="chat-composer-paste-modal-header">
                  <div class="chat-composer-paste-modal-title">
                    <FileText size={15} />
                    <span>{copy.pasteNumberPrefix}{capsule().index}</span>
                    <span class="chat-composer-paste-modal-meta">
                      {pasteModalDraft().length}{copy.pasteCharactersBetween}{pasteModalDraft().split(/\r?\n/).length}{copy.pasteLineSuffix}
                    </span>
                  </div>
                  <button
                    type="button"
                    class="chat-composer-modal-close"
                    aria-label={copy.close}
                    onClick={closePasteModal}
                  >
                    <X size={15} />
                  </button>
                </div>

                <textarea
                  class="chat-composer-paste-modal-textarea"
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
                      <span>{copy.delete}</span>
                    </button>
                  </div>
                  <div class="chat-composer-paste-modal-right">
                    <button
                      type="button"
                      class="chat-composer-modal-btn is-subtle"
                      onClick={closePasteModal}
                    >
                      {copy.cancel}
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
      <div class="chat-composer-footer">
        <div class="chat-composer-footer-meta">
          <span class="chat-composer-mode-pill">{props.connectionModeLabel}</span>

          <Show when={props.hostLabel}>
            <span class="chat-composer-sep" aria-hidden="true" />
            <span class="chat-composer-host" title={props.hostLabel}>
              {props.hostLabel}
            </span>
          </Show>

          <span class="chat-composer-sep" aria-hidden="true" />
          <span class="chat-composer-hint">{props.enterHintLabel}</span>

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

            {/* Cache heat 5-min countdown pill */}
            <Show when={props.cacheStatus}>
              {(cache) => {
                const hitLabel = () => formatHitRate(cache().hitRate);
                return (
                  <div class="chat-composer-pill-wrap">
                    <span class={`chat-composer-status-pill is-cache-${cacheTone()}`}>
                      <Flame size={11} />
                      <span>
                        {cacheRemainingSec() > 0
                          ? formatCountdown(cacheRemainingSec())
                          : copy.coldCache}
                      </span>
                    </span>

                    <div class="chat-composer-pill-tooltip" role="tooltip">
                      <div class="pill-tooltip-title">{copy.cacheHeading}</div>
                      <div class="pill-tooltip-row">
                        <span>{copy.cacheStatus}</span>
                        <span>
                          {cacheTone() === "hot"
                            ? copy.warmCache
                            : cacheTone() === "cooling"
                              ? copy.coolingCache
                              : copy.cooledCache}
                        </span>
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
                    class="chat-composer-status-pill is-clickable"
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
                    <span>{formatMemoryBytes(mem().rssBytes)}</span>
                  </button>
                );
              }}
            </Show>
          </div>
        </Show>
      </div>
    </div>
  );
}
