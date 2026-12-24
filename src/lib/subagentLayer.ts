/** 侧滑层进出场标准时长（与 SubagentLayer.css 保持一致） */
export const SUBAGENT_LAYER_DURATION_MS = 300;

export type SubagentStatus =
  | "running"
  | "working"
  | "done"
  | "completed"
  | "finished"
  | "idle"
  | "waiting"
  | "standby"
  | "stopping"
  | "failed"
  | "error"
  | "canceled"
  | "killed"
  | "unknown"
  | (string & {});

export type SubagentBadgeTone = "muted" | "accent" | "success" | "warn" | "danger";

export interface SubagentDescriptor {
  /** 子智能体唯一标识（用于幂等更新与单层原地替换判断） */
  id: string;
  /** 顶部栏展示的任务标题 */
  title: string;
  /** 可选角色或代理类型（如 reviewer / explore） */
  agentType?: string | null;
  /** 可选运行状态 */
  status?: SubagentStatus | null;
  /** 可选自定义状态文案（优先于默认状态文案） */
  statusLabel?: string | null;
  /** 可选模型标识 */
  model?: string | null;
  /** 可选耗时文案 */
  duration?: string | null;
  /** 可选副标题（用于 tooltip 或补充说明） */
  subtitle?: string | null;
}

export interface SubagentLayerEntry<T extends SubagentDescriptor = SubagentDescriptor> {
  item: T;
  key: number;
  leaving: boolean;
}

/**
 * 单层子智能体侧滑状态：
 * - 始终最多持有 1 个 entry，绝不堆叠多层栈；
 * - 切到另一个子智能体时原地替换并递增 key；
 * - 同 id 数据更新时保持 key 不变，避免重播动画或丢失滚动条；
 * - 关闭时标记 leaving 以播放退场动效，退场结束后再卸载。
 */
export interface SubagentLayerState<T extends SubagentDescriptor = SubagentDescriptor> {
  entry: SubagentLayerEntry<T> | null;
  seq: number;
}

export function createSubagentLayerState<
  T extends SubagentDescriptor = SubagentDescriptor,
>(): SubagentLayerState<T> {
  return { entry: null, seq: 0 };
}

export function getActiveSubagent<T extends SubagentDescriptor = SubagentDescriptor>(
  state: SubagentLayerState<T>,
): T | null {
  if (!state.entry || state.entry.leaving) return null;
  return state.entry.item;
}

export function isSubagentLayerOpen<T extends SubagentDescriptor = SubagentDescriptor>(
  state: SubagentLayerState<T>,
): boolean {
  return Boolean(state.entry && !state.entry.leaving);
}

/**
 * 打开或原地替换单个子智能体层。
 * - 若当前已打开同 id 且未在退场：原地刷新 item，保留原 key（不重播滑入动画）。
 * - 若当前未打开、正在退场、或为不同 id：原地替换为单层并分配新 key（不叠多层栈）。
 */
export function openSubagentLayer<T extends SubagentDescriptor = SubagentDescriptor>(
  state: SubagentLayerState<T>,
  item: T,
): SubagentLayerState<T> {
  const current = state.entry;
  if (current && !current.leaving && current.item.id === item.id) {
    if (current.item === item) return state;
    return {
      entry: { ...current, item },
      seq: state.seq,
    };
  }
  const nextSeq = state.seq + 1;
  return {
    entry: {
      item,
      key: nextSeq,
      leaving: false,
    },
    seq: nextSeq,
  };
}

/** 开始关闭当前子智能体层（进入退场态，保持 DOM 挂载直到动画结束）。 */
export function beginCloseSubagentLayer<T extends SubagentDescriptor = SubagentDescriptor>(
  state: SubagentLayerState<T>,
): SubagentLayerState<T> {
  if (!state.entry || state.entry.leaving) return state;
  return {
    entry: { ...state.entry, leaving: true },
    seq: state.seq,
  };
}

/**
 * 完成退场并卸载层。
 * 传入 key 时做版本校验，防止过期的退场定时器误清掉已新打开的子智能体。
 */
export function finishCloseSubagentLayer<T extends SubagentDescriptor = SubagentDescriptor>(
  state: SubagentLayerState<T>,
  key?: number,
): SubagentLayerState<T> {
  if (!state.entry || !state.entry.leaving) return state;
  if (typeof key === "number" && state.entry.key !== key) return state;
  return {
    entry: null,
    seq: state.seq,
  };
}

/** 同步外部受控 subagent 值到单层状态机。 */
export function syncSubagentLayerItem<T extends SubagentDescriptor = SubagentDescriptor>(
  state: SubagentLayerState<T>,
  item: T | null | undefined,
): SubagentLayerState<T> {
  if (!item) return beginCloseSubagentLayer(state);
  return openSubagentLayer(state, item);
}

export interface SubagentEscapeEventLike {
  key: string;
  defaultPrevented?: boolean;
  isComposing?: boolean;
  keyCode?: number;
  ctrlKey?: boolean;
  metaKey?: boolean;
  altKey?: boolean;
  shiftKey?: boolean;
}

export interface EscapeElementLike {
  tagName?: string;
  type?: string;
  value?: string;
  textContent?: string | null;
  isContentEditable?: boolean;
  isConnected?: boolean;
  hidden?: boolean;
  closest?: (selector: string) => unknown;
  matches?: (selector: string) => boolean;
  getAttribute?: (name: string) => string | null;
}

export interface EscapeDocumentLike {
  activeElement?: EscapeElementLike | null;
  querySelector?: (selector: string) => EscapeElementLike | null;
  querySelectorAll?: (selector: string) => ArrayLike<EscapeElementLike>;
}

export interface EscapeContainerLike {
  isConnected: boolean;
  closest: (selector: string) => Element | null;
  ownerDocument: Pick<Document, "querySelectorAll"> | null;
}

export interface SubagentEscapeContext {
  isOpen: boolean;
  event: SubagentEscapeEventLike;
  activeElement?: EscapeElementLike | null;
  document?: EscapeDocumentLike | null;
  container?: EscapeContainerLike | null;
  /** 可选：由调用方结合 overlayFocus.isTopmostModal(container) 传入的顶层状态 */
  isTopmost?: boolean;
}

const MODAL_OVERLAY_SELECTOR =
  'dialog[open], [role="dialog"][aria-modal="true"], [role="alertdialog"][aria-modal="true"]';
const OPEN_MENU_SELECTOR = '[role="menu"]';
const OVERLAY_ANCESTOR_SELECTOR =
  'dialog[open], [role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"]';

const NON_TEXT_INPUT_TYPES = new Set([
  "button",
  "checkbox",
  "color",
  "file",
  "hidden",
  "image",
  "radio",
  "range",
  "reset",
  "submit",
]);

function isElementVisibleAndOpen(el: EscapeElementLike | null | undefined): boolean {
  if (!el) return false;
  if (el.isConnected === false) return false;
  if (el.hidden === true) return false;
  if (typeof el.getAttribute === "function" && el.getAttribute("aria-hidden") === "true") {
    return false;
  }
  if (typeof el.closest === "function" && (el.closest("[hidden]") || el.closest("[inert]"))) {
    return false;
  }
  return true;
}

function hasVisibleOpenMenu(doc: EscapeDocumentLike | null | undefined): boolean {
  if (!doc) return false;
  if (typeof doc.querySelectorAll === "function") {
    const menus = Array.from(doc.querySelectorAll(OPEN_MENU_SELECTOR));
    return menus.some((menu) => isElementVisibleAndOpen(menu));
  }
  if (typeof doc.querySelector === "function") {
    return isElementVisibleAndOpen(doc.querySelector(OPEN_MENU_SELECTOR));
  }
  return false;
}

function hasBlockingModal(
  container: EscapeContainerLike | null | undefined,
  doc: EscapeDocumentLike | null | undefined,
  isTopmost?: boolean,
): boolean {
  if (isTopmost === false) return true;
  const queryDoc = doc ?? (container?.ownerDocument as EscapeDocumentLike | null | undefined) ?? null;
  if (queryDoc) {
    if (typeof queryDoc.querySelectorAll === "function") {
      const modals = Array.from(queryDoc.querySelectorAll(MODAL_OVERLAY_SELECTOR));
      if (modals.some((modal) => isElementVisibleAndOpen(modal))) return true;
    } else if (typeof queryDoc.querySelector === "function") {
      if (isElementVisibleAndOpen(queryDoc.querySelector(MODAL_OVERLAY_SELECTOR))) return true;
    }
  }
  return false;
}

function isEditableWithNonEmptyContent(el: EscapeElementLike | null | undefined): boolean {
  if (!el) return false;
  const tag = (el.tagName ?? "").toUpperCase();

  if (tag === "TEXTAREA") {
    return typeof el.value === "string" && el.value.length > 0;
  }

  if (tag === "INPUT") {
    const inputType = (el.type ?? "text").toLowerCase();
    if (NON_TEXT_INPUT_TYPES.has(inputType)) return false;
    return typeof el.value === "string" && el.value.length > 0;
  }

  const editableAttr = typeof el.getAttribute === "function" ? el.getAttribute("contenteditable") : null;
  const isEditable =
    el.isContentEditable === true
    || editableAttr === ""
    || editableAttr === "true"
    || editableAttr === "plaintext-only"
    || Boolean(
      typeof el.closest === "function"
        && el.closest('[contenteditable=""], [contenteditable="true"], [contenteditable="plaintext-only"]'),
    );

  if (isEditable) {
    const raw = (el.textContent ?? "").replace(/\u200B/g, "");
    return raw.trim().length > 0;
  }

  return false;
}

/**
 * 智能 Esc 返回保护：
 * 当且仅当侧滑层处于打开态、按下裸 Escape 且满足以下全部条件时返回 true：
 * 1. 事件未被 defaultPrevented 且不在 IME 组合输入中（isComposing / keyCode === 229）；
 * 2. 当前没有更高层模态弹窗（<dialog open> / aria-modal="true"）或可见右键/下拉菜单（[role="menu"]）；
 * 3. 焦点不在弹窗/菜单/列表框内；
 * 4. 焦点不在**非空**的 input / textarea / [contenteditable] 编辑区域内（空输入框允许 Esc 一步返回）。
 */
export function shouldCloseSubagentOnEscape(ctx: SubagentEscapeContext): boolean {
  if (!ctx.isOpen) return false;

  const { event } = ctx;
  if (
    event.key !== "Escape"
    || event.defaultPrevented
    || event.isComposing
    || event.keyCode === 229
    || event.ctrlKey
    || event.metaKey
    || event.altKey
    || event.shiftKey
  ) {
    return false;
  }

  const doc = ctx.document ?? null;
  if (hasBlockingModal(ctx.container, doc, ctx.isTopmost)) return false;
  if (hasVisibleOpenMenu(doc)) return false;

  const active = ctx.activeElement !== undefined ? ctx.activeElement : (doc?.activeElement ?? null);
  if (active && typeof active.closest === "function") {
    if (active.closest(OVERLAY_ANCESTOR_SELECTOR)) return false;
  }

  if (isEditableWithNonEmptyContent(active)) return false;

  return true;
}

/** 将子智能体状态映射到 `.ag-pill` 柔和语调。 */
export function resolveSubagentStatusTone(status?: SubagentStatus | null): SubagentBadgeTone {
  const norm = (status ?? "").trim().toLowerCase();
  switch (norm) {
    case "running":
    case "working":
      return "accent";
    case "done":
    case "completed":
    case "finished":
      return "success";
    case "failed":
    case "error":
      return "danger";
    case "stopping":
    case "canceled":
      return "warn";
    default:
      return "muted";
  }
}

export interface SubagentStatusLabels {
  statusRunning: string;
  statusDone: string;
  statusFailed: string;
  statusCanceled: string;
  statusWaiting: string;
  statusStopping: string;
  statusKilled: string;
}

export function resolveSubagentStatusText(
  status: SubagentStatus | null | undefined,
  labels: SubagentStatusLabels,
): string | null {
  const norm = (status ?? "").trim().toLowerCase();
  if (!norm) return null;
  switch (norm) {
    case "running":
    case "working":
      return labels.statusRunning;
    case "done":
    case "completed":
    case "finished":
      return labels.statusDone;
    case "failed":
    case "error":
      return labels.statusFailed;
    case "canceled":
      return labels.statusCanceled;
    case "waiting":
    case "idle":
    case "standby":
      return labels.statusWaiting;
    case "stopping":
      return labels.statusStopping;
    case "killed":
      return labels.statusKilled;
    default:
      return status ?? null;
  }
}

/** 同时检测系统 prefers-reduced-motion 与应用内 [data-motion-level="reduced"]。 */
export function prefersReducedMotion(
  win: Pick<Window, "matchMedia"> | null | undefined = typeof window !== "undefined" ? window : null,
  doc: Pick<Document, "documentElement" | "querySelector"> | null | undefined =
    typeof document !== "undefined" ? document : null,
): boolean {
  if (doc?.documentElement?.getAttribute?.("data-motion-level") === "reduced") {
    return true;
  }
  if (typeof doc?.querySelector === "function" && doc.querySelector('[data-motion-level="reduced"]')) {
    return true;
  }
  if (typeof win?.matchMedia === "function") {
    try {
      return win.matchMedia("(prefers-reduced-motion: reduce)").matches;
    } catch {
      return false;
    }
  }
  return false;
}
