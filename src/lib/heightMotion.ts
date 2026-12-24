/**
 * 单观察器 FLIP 高度动效核心模块（框架无关，零 React 依赖）。
 *
 * 区分两类回合高度变化：
 * 1. 已武装（用户点击折叠/展开、步骤展开、编辑用户气泡后 150ms 窗口内）：
 *    在虚拟列表当帧同步完成测量与布局更新后，仅通过合成层 `transform: translateY(...)`
 *    平滑滑动位移的兄弟回合，并对显著长高的目标回合施加 `clip-path` 揭开动画
 *    （绝不逐帧修改 `height` 触发布局重排）。
 * 2. 未武装（流式吐字增长）或低动效模式开启：
 *    返回空动画计划，当帧同步更新后续虚拟行位置，杜绝文字重叠与滞后一帧闪烁。
 */

export const ARM_WINDOW_MS = 150;
export const FLIP_DURATION_MS = 220;
export const FLIP_EASING = "cubic-bezier(0.33, 1, 0.68, 1)";

export const MIN_SIBLING_SHIFT_PX = 1;
export const MIN_REVEAL_GROWTH_PX = 2;
export const HEIGHT_CHANGE_EPSILON_PX = 0.5;

export const FLIP_ANIMATION_ID = "ag-height-flip";
export const REVEAL_ANIMATION_ID = "ag-height-reveal";

export interface HeightMotionRect {
  key: string;
  index: number;
  top: number;
  height: number;
}

export type HeightMotionRectCollection =
  | readonly HeightMotionRect[]
  | ReadonlyMap<string, HeightMotionRect>;

export interface PlanHeightMotionInput {
  armed: boolean;
  triggerIndex?: number;
  prevRects: HeightMotionRectCollection;
  nextRects: HeightMotionRectCollection;
  reducedMotion: boolean;
  durationMs?: number;
  easing?: string;
  minShiftPx?: number;
  minRevealGrowthPx?: number;
}

export interface SiblingFlipTransition {
  key: string;
  index: number;
  fromY: number;
  toY: 0;
  keyframes: [{ transform: string }, { transform: string }];
  duration: number;
  easing: string;
}

export interface RevealClipTransition {
  key: string;
  index: number;
  prevHeight: number;
  nextHeight: number;
  hiddenBottomPx: number;
  keyframes: [{ clipPath: string }, { clipPath: string }];
  duration: number;
  easing: string;
}

export interface HeightMotionPlan {
  siblings: SiblingFlipTransition[];
  reveal: RevealClipTransition | null;
}

export interface HeightMotionAnimationLike {
  cancel(): void;
  onfinish?: ((ev?: unknown) => void) | null;
  oncancel?: ((ev?: unknown) => void) | null;
}

export interface HeightMotionElementLike {
  getBoundingClientRect?: () => { top: number; height: number; width?: number };
  childElementCount?: number;
  offsetTop?: number;
  offsetHeight?: number;
  animate?: (
    keyframes: Keyframe[] | PropertyIndexedKeyframes | null,
    options?: number | KeyframeAnimationOptions,
  ) => HeightMotionAnimationLike;
}

export interface ResizeObserverEntryLike {
  target: unknown;
  contentRect?: { height?: number };
  borderBoxSize?: ReadonlyArray<{ blockSize?: number }> | { blockSize?: number };
}

export interface ResizeObserverLike {
  observe(target: unknown): void;
  unobserve(target: unknown): void;
  disconnect(): void;
}

export type ResizeObserverConstructorLike = new (
  callback: (entries: readonly ResizeObserverEntryLike[]) => void,
) => ResizeObserverLike;

export interface ReducedMotionWindowLike {
  matchMedia?: (query: string) => { matches: boolean };
}

export interface ReducedMotionDocumentLike {
  documentElement?: {
    dataset?: { motionLevel?: string };
    getAttribute?: (name: string) => string | null;
  } | null;
}

export interface HeightMotionMeasureEntry {
  key: string;
  index: number;
  element: HeightMotionElementLike;
  prevHeight: number;
  nextHeight: number;
  deltaHeight: number;
}

export interface HeightMotionControllerOptions {
  /**
   * 每次 ResizeObserver 回调批量汇总所有变动项后，先同步触发此回调，
   * 以便虚拟列表在同一帧内一次性更新高度缓存与后续行偏移。
   */
  onMeasureBatch: (entries: readonly HeightMotionMeasureEntry[]) => void;
  /** 可选：动画计划计算完成并应用后的通知钩子。 */
  onPlanApplied?: (plan: HeightMotionPlan) => void;
  /** 可选：自定义节点位置与高度读取器（默认读取 getBoundingClientRect）。 */
  measureRect?: (el: HeightMotionElementLike) => { top: number; height: number };
  /** 可选：自定义低动效判定（默认检测 prefers-reduced-motion 与 data-motion-level="reduced"）。 */
  isReducedMotion?: () => boolean;
  /** 可选：自定义时钟（默认 performance.now）。 */
  now?: () => number;
  /** 可选：注入 ResizeObserver 构造器（默认使用全局 ResizeObserver，方便单测）。 */
  ResizeObserverCtor?: ResizeObserverConstructorLike | null;
  /** 可选：注入 window/document 供双低动效检测。 */
  win?: ReducedMotionWindowLike | null;
  doc?: ReducedMotionDocumentLike | null;
  /** 武装窗口时长，默认 150ms。 */
  armWindowMs?: number;
  /** FLIP 与揭开动画时长，默认 220ms。 */
  durationMs?: number;
  /** 缓动曲线，默认 cubic-bezier(0.33, 1, 0.68, 1)。 */
  easing?: string;
  /**
   * 可选：透传给兄弟 FLIP `el.animate` 的 WAAPI `composite` 模式。
   * 推荐将 `observeItem` 绑定在不承载定位 `transform` 的节点（如 `top`/spacer 定位容器或内层 wrapper）；
   * 若必须直接绑定在使用 inline `transform: translateY(...)` 定位的虚拟行节点上，可显式传入 `"add"` 避免覆盖定位偏移。
   */
  composite?: CompositeOperation;
  /**
   * 可选：是否在每个元素首次收到 ResizeObserver 回调且 height > 0 时强制通过
   * `onMeasureBatch` 上报一次真实高度（即使与 observeItem 时同步读取的初始高度相同），
   * 避免虚拟列表停留在初始估算高度。首次补报不触发 FLIP 动画，默认 false。
   */
  reportInitialMeasurements?: boolean;
}

export interface HeightMotionController {
  /**
   * 注册已挂载回合容器到唯一 ResizeObserver。
   * 约定：被观察节点默认不应直接承载虚拟列表定位 `transform`（请绑定在 `top`/spacer 定位节点或内层 wrapper 上，
   * 或在控制器选项中显式配置 `composite: "add"`）。
   */
  observeItem(index: number, key: string, el: HeightMotionElementLike): void;
  unobserveItem(key: string): void;
  /** 主动批量读取当前所有已挂载节点的真实高度并回调 onMeasureBatch（不触发 FLIP 动画）。 */
  measureAllMounted(): void;
  arm(triggerIndex?: number): void;
  disarm(): void;
  isArmed(nowMs?: number): boolean;
  cancelAll(): void;
  getObservedCount(): number;
  dispose(): void;
}

/**
 * 格式化像素值：保留至多 2 位小数，消除浮点尾噪与 -0。
 */
function formatPx(value: number): string {
  const rounded = Math.round(value * 100) / 100;
  const normalized = Object.is(rounded, -0) ? 0 : rounded;
  return `${normalized}px`;
}

function toRectMap(rects: HeightMotionRectCollection): Map<string, HeightMotionRect> {
  if (rects instanceof Map) {
    return new Map(rects);
  }
  const map = new Map<string, HeightMotionRect>();
  for (const rect of rects as readonly HeightMotionRect[]) {
    map.set(rect.key, rect);
  }
  return map;
}

function toSortedRectList(rects: HeightMotionRectCollection): HeightMotionRect[] {
  const list =
    rects instanceof Map
      ? Array.from(rects.values())
      : Array.from(rects as readonly HeightMotionRect[]);
  return list.sort((a, b) => a.index - b.index);
}

/**
 * 判断武装窗口是否仍有效（含窗口右边界 nowMs === armedUntilMs）。
 */
export function isHeightMotionArmed(armedUntilMs: number, nowMs: number): boolean {
  return (
    Number.isFinite(armedUntilMs) &&
    Number.isFinite(nowMs) &&
    armedUntilMs > 0 &&
    nowMs <= armedUntilMs
  );
}

/**
 * 检测 AntiCode 双低动效状态：
 * 1. 系统级：`@media (prefers-reduced-motion: reduce)`
 * 2. 应用级：`document.documentElement.dataset.motionLevel === "reduced"`
 *    （或 `data-motion-level="reduced"` 属性）
 */
export function isReducedMotionPreferred(env?: {
  win?: ReducedMotionWindowLike | null;
  doc?: ReducedMotionDocumentLike | null;
}): boolean {
  const win =
    env && "win" in env
      ? env.win
      : typeof window !== "undefined"
        ? (window as unknown as ReducedMotionWindowLike)
        : null;
  const doc =
    env && "doc" in env
      ? env.doc
      : typeof document !== "undefined"
        ? (document as unknown as ReducedMotionDocumentLike)
        : null;

  try {
    if (win?.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches) {
      return true;
    }
  } catch {
    // 某些受限环境可能抛出 matchMedia 异常，忽略并继续检查应用级属性
  }

  const root = doc?.documentElement;
  if (!root) return false;
  if (root.dataset?.motionLevel === "reduced") return true;
  if (root.getAttribute?.("data-motion-level") === "reduced") return true;
  return false;
}

/**
 * 纯算法：根据武装状态、低动效偏好与变更前后的节点几何信息，
 * 生成兄弟回合 FLIP 位移计划与目标回合 clip-path 揭开计划。
 */
export function planHeightMotionTransitions(input: PlanHeightMotionInput): HeightMotionPlan {
  const {
    armed,
    triggerIndex,
    prevRects,
    nextRects,
    reducedMotion,
    durationMs = FLIP_DURATION_MS,
    easing = FLIP_EASING,
    minShiftPx = MIN_SIBLING_SHIFT_PX,
    minRevealGrowthPx = MIN_REVEAL_GROWTH_PX,
  } = input;

  if (!armed || reducedMotion) {
    return { siblings: [], reveal: null };
  }

  const prevMap = toRectMap(prevRects);
  const nextList = toSortedRectList(nextRects);

  const siblings: SiblingFlipTransition[] = [];
  let revealCandidate: {
    rect: HeightMotionRect;
    prevHeight: number;
    growth: number;
  } | null = null;

  for (const next of nextList) {
    const prev = prevMap.get(next.key);
    if (!prev) continue;

    const fromY = prev.top - next.top;
    if (Number.isFinite(fromY) && Math.abs(fromY) >= minShiftPx) {
      siblings.push({
        key: next.key,
        index: next.index,
        fromY,
        toY: 0,
        keyframes: [
          { transform: `translateY(${formatPx(fromY)})` },
          { transform: "translateY(0)" },
        ],
        duration: durationMs,
        easing,
      });
    }

    const growth = next.height - prev.height;
    if (!Number.isFinite(growth) || growth <= minRevealGrowthPx) {
      continue;
    }

    if (triggerIndex !== undefined) {
      if (next.index === triggerIndex) {
        revealCandidate = { rect: next, prevHeight: prev.height, growth };
      }
    } else if (!revealCandidate || growth > revealCandidate.growth) {
      revealCandidate = { rect: next, prevHeight: prev.height, growth };
    }
  }

  const reveal: RevealClipTransition | null = revealCandidate
    ? {
        key: revealCandidate.rect.key,
        index: revealCandidate.rect.index,
        prevHeight: revealCandidate.prevHeight,
        nextHeight: revealCandidate.rect.height,
        hiddenBottomPx: revealCandidate.growth,
        keyframes: [
          { clipPath: `inset(0 0 ${formatPx(revealCandidate.growth)} 0)` },
          { clipPath: "inset(0 0 0 0)" },
        ],
        duration: durationMs,
        easing,
      }
    : null;

  return { siblings, reveal };
}

interface ObservedItemRecord {
  key: string;
  index: number;
  element: HeightMotionElementLike;
  lastRect: HeightMotionRect;
  initialReported: boolean;
  flipAnimation: HeightMotionAnimationLike | null;
  revealAnimation: HeightMotionAnimationLike | null;
}

function defaultNow(): number {
  if (typeof performance !== "undefined" && typeof performance.now === "function") {
    return performance.now();
  }
  return Date.now();
}

function readEntryHeight(entry: ResizeObserverEntryLike): number | null {
  const borderBox = entry.borderBoxSize;
  if (Array.isArray(borderBox) && borderBox.length > 0) {
    const blockSize = borderBox[0]?.blockSize;
    if (typeof blockSize === "number" && Number.isFinite(blockSize)) {
      return blockSize;
    }
  } else if (
    borderBox &&
    typeof borderBox === "object" &&
    "blockSize" in borderBox &&
    typeof borderBox.blockSize === "number" &&
    Number.isFinite(borderBox.blockSize)
  ) {
    return borderBox.blockSize;
  }

  const contentHeight = entry.contentRect?.height;
  if (typeof contentHeight === "number" && Number.isFinite(contentHeight)) {
    return contentHeight;
  }
  return null;
}

function readElementRect(
  el: HeightMotionElementLike,
  measureRect?: (el: HeightMotionElementLike) => { top: number; height: number; width?: number },
  entry?: ResizeObserverEntryLike,
): { top: number; height: number; width?: number } {
  if (measureRect) {
    return measureRect(el);
  }
  if (typeof el.getBoundingClientRect === "function") {
    const rect = el.getBoundingClientRect();
    return {
      top: Number.isFinite(rect.top) ? rect.top : 0,
      height: Number.isFinite(rect.height) ? rect.height : 0,
      width: typeof rect.width === "number" && Number.isFinite(rect.width) ? rect.width : undefined,
    };
  }
  const entryHeight = entry ? readEntryHeight(entry) : null;
  return {
    top: typeof el.offsetTop === "number" && Number.isFinite(el.offsetTop) ? el.offsetTop : 0,
    height:
      entryHeight ??
      (typeof el.offsetHeight === "number" && Number.isFinite(el.offsetHeight)
        ? el.offsetHeight
        : 0),
  };
}

/**
 * Determine whether a measured rect represents a genuinely laid-out element.
 * Allows 0px height strictly when the element has positive layout width and zero child elements
 * (e.g. an empty virtualized message slot), while rejecting detached/display:none 0x0 elements.
 */
function isMeasurableElementRect(
  el: HeightMotionElementLike,
  rect: { height: number; width?: number },
): boolean {
  if (!Number.isFinite(rect.height) || rect.height < 0) return false;
  if (rect.height > 0) return true;
  return (
    typeof rect.width === "number" &&
    Number.isFinite(rect.width) &&
    rect.width > 0 &&
    el.childElementCount === 0
  );
}

function safeCancel(animation: HeightMotionAnimationLike | null): void {
  if (!animation) return;
  try {
    animation.cancel();
  } catch {
    // 忽略已脱离文档或宿主实现的取消异常
  }
}

function resolveResizeObserverCtor(
  explicit: ResizeObserverConstructorLike | null | undefined,
): ResizeObserverConstructorLike | null {
  if (explicit !== undefined) return explicit;
  if (typeof ResizeObserver !== "undefined") {
    return ResizeObserver as unknown as ResizeObserverConstructorLike;
  }
  return null;
}

/**
 * 创建单观察器 FLIP 高度动效控制器。
 *
 * 全列表仅创建唯一一个 ResizeObserver 实例，监听所有已挂载回合容器；
 * 每次回调批量汇总变更 -> 先通知虚拟列表同步重排 -> 再按武装状态与双低动效规则
 * 执行 Web Animations API 合成层 FLIP 与 clip-path 揭开动画。
 */
export function createHeightMotionController(
  options: HeightMotionControllerOptions,
): HeightMotionController {
  const {
    onMeasureBatch,
    onPlanApplied,
    measureRect,
    isReducedMotion,
    now = defaultNow,
    ResizeObserverCtor,
    win,
    doc,
    armWindowMs = ARM_WINDOW_MS,
    durationMs = FLIP_DURATION_MS,
    easing = FLIP_EASING,
    composite,
    reportInitialMeasurements = false,
  } = options;

  const itemsByKey = new Map<string, ObservedItemRecord>();
  const keyByElement = new Map<HeightMotionElementLike, string>();

  let disposed = false;
  let armedUntilMs = 0;
  let armedTriggerIndex: number | undefined;
  let armedSnapshot: Map<string, HeightMotionRect> | null = null;

  const checkReducedMotion = (): boolean => {
    if (isReducedMotion) return Boolean(isReducedMotion());
    const env: {
      win?: ReducedMotionWindowLike | null;
      doc?: ReducedMotionDocumentLike | null;
    } = {};
    if ("win" in options) env.win = win;
    if ("doc" in options) env.doc = doc;
    return isReducedMotionPreferred(Object.keys(env).length > 0 ? env : undefined);
  };

  const captureCurrentRects = (): Map<string, HeightMotionRect> => {
    const snapshot = new Map<string, HeightMotionRect>();
    for (const item of itemsByKey.values()) {
      const measured = readElementRect(item.element, measureRect);
      snapshot.set(item.key, {
        key: item.key,
        index: item.index,
        top: measured.top,
        height: measured.height,
      });
    }
    return snapshot;
  };

  const cancelItemAnimations = (item: ObservedItemRecord): void => {
    safeCancel(item.flipAnimation);
    item.flipAnimation = null;
    safeCancel(item.revealAnimation);
    item.revealAnimation = null;
  };

  const cancelAll = (): void => {
    for (const item of itemsByKey.values()) {
      cancelItemAnimations(item);
    }
  };

  const clearArmState = (): void => {
    armedUntilMs = 0;
    armedTriggerIndex = undefined;
    armedSnapshot = null;
  };

  const applyPlan = (plan: HeightMotionPlan): void => {
    for (const transition of plan.siblings) {
      const item = itemsByKey.get(transition.key);
      if (!item || typeof item.element.animate !== "function") continue;
      safeCancel(item.flipAnimation);
      item.flipAnimation = null;

      let anim: HeightMotionAnimationLike | null = null;
      try {
        const animOptions: KeyframeAnimationOptions = {
          duration: transition.duration,
          easing: transition.easing,
          id: FLIP_ANIMATION_ID,
        };
        if (composite !== undefined) {
          animOptions.composite = composite;
        }
        anim = item.element.animate(transition.keyframes, animOptions);
      } catch {
        anim = null;
      }
      if (!anim) continue;

      item.flipAnimation = anim;
      const clearIfCurrent = () => {
        if (item.flipAnimation === anim) {
          item.flipAnimation = null;
        }
      };
      anim.onfinish = clearIfCurrent;
      anim.oncancel = clearIfCurrent;
    }

    if (plan.reveal) {
      const item = itemsByKey.get(plan.reveal.key);
      if (item && typeof item.element.animate === "function") {
        safeCancel(item.revealAnimation);
        item.revealAnimation = null;

        let anim: HeightMotionAnimationLike | null = null;
        try {
          anim = item.element.animate(plan.reveal.keyframes, {
            duration: plan.reveal.duration,
            easing: plan.reveal.easing,
            id: REVEAL_ANIMATION_ID,
          });
        } catch {
          anim = null;
        }
        if (anim) {
          item.revealAnimation = anim;
          const clearIfCurrent = () => {
            if (item.revealAnimation === anim) {
              item.revealAnimation = null;
            }
          };
          anim.onfinish = clearIfCurrent;
          anim.oncancel = clearIfCurrent;
        }
      }
    }
  };

  const handleResizeEntries = (entries: readonly ResizeObserverEntryLike[]): void => {
    if (disposed || entries.length === 0) return;

    const currentNow = now();
    const armed = isHeightMotionArmed(armedUntilMs, currentNow);
    const triggerIndex = armed ? armedTriggerIndex : undefined;

    // 同一帧内同一节点可能出现多条 entry，按 key 去重并保留最新条目（仅处理本批变动节点）。
    const latestByKey = new Map<
      string,
      { item: ObservedItemRecord; entry: ResizeObserverEntryLike }
    >();
    for (const entry of entries) {
      const target = entry.target as HeightMotionElementLike;
      const key = keyByElement.get(target);
      if (key === undefined) continue;
      const item = itemsByKey.get(key);
      if (!item) continue;
      latestByKey.set(key, { item, entry });
    }

    const batch: HeightMotionMeasureEntry[] = [];
    let hasRealHeightChange = false;
    for (const { item, entry } of latestByKey.values()) {
      const lastReportedHeight = item.lastRect.height;
      const armedPrevHeight = armed ? armedSnapshot?.get(item.key)?.height : undefined;
      const prevHeight = armedPrevHeight ?? lastReportedHeight;
      const measured = readElementRect(item.element, measureRect, entry);
      const deltaFromArmed = measured.height - prevHeight;
      const deltaFromReported = measured.height - lastReportedHeight;
      const hasArmedDelta =
        Number.isFinite(deltaFromArmed) && Math.abs(deltaFromArmed) >= HEIGHT_CHANGE_EPSILON_PX;
      const hasReportedDelta =
        Number.isFinite(deltaFromReported) && Math.abs(deltaFromReported) >= HEIGHT_CHANGE_EPSILON_PX;
      const isRealDelta = hasArmedDelta || hasReportedDelta;
      const deltaHeight = hasArmedDelta
        ? deltaFromArmed
        : hasReportedDelta
          ? deltaFromReported
          : Number.isFinite(deltaFromArmed)
            ? deltaFromArmed
            : 0;
      const effectivePrevHeight = hasArmedDelta ? prevHeight : lastReportedHeight;
      const measurable = isMeasurableElementRect(item.element, measured);
      const isInitialReport =
        reportInitialMeasurements && !item.initialReported && measurable;
      if (!isRealDelta && !isInitialReport) {
        continue;
      }
      if (isRealDelta) {
        hasRealHeightChange = true;
      }
      if (measurable) {
        item.initialReported = true;
      }
      batch.push({
        key: item.key,
        index: item.index,
        element: item.element,
        prevHeight: effectivePrevHeight,
        nextHeight: measured.height,
        deltaHeight,
      });
    }

    if (batch.length === 0) {
      if (!armed) clearArmState();
      return;
    }

    batch.sort((a, b) => a.index - b.index);

    // 若已指定 triggerIndex，仅当本批变动包含目标项且存在真实高度变化时才认定命中武装；
    // 纯首次高度补报与流式输出均按未武装同步更新，不误触 FLIP 或误消耗武装态。
    const effectiveArmed =
      armed &&
      hasRealHeightChange &&
      (triggerIndex === undefined ||
        batch.some(
          (entry) =>
            entry.index === triggerIndex && Math.abs(entry.deltaHeight) >= HEIGHT_CHANGE_EPSILON_PX,
        ));

    const reducedMotion = effectiveArmed ? checkReducedMotion() : false;

    // 未武装（流式吐字热路径）或低动效模式：零动画，且避免对未变更兄弟节点全量触发布局回流。
    if (!effectiveArmed || reducedMotion) {
      if (effectiveArmed) {
        clearArmState();
        cancelAll();
      } else if (!armed) {
        clearArmState();
      } else {
        for (const entry of batch) {
          const item = itemsByKey.get(entry.key);
          if (item) cancelItemAnimations(item);
        }
      }

      onMeasureBatch(batch);

      for (const entry of batch) {
        const item = itemsByKey.get(entry.key);
        if (item) {
          item.lastRect = {
            ...item.lastRect,
            index: entry.index,
            height: entry.nextHeight,
          };
        }
      }

      // 武装态仍保留等待目标项时，同步刷新快照基线，避免把本批流式高度差混入后续目标项 FLIP。
      if (armed && !effectiveArmed) {
        const refreshed = captureCurrentRects();
        armedSnapshot = refreshed;
        for (const [key, rect] of refreshed) {
          const item = itemsByKey.get(key);
          if (item) item.lastRect = rect;
        }
      }

      onPlanApplied?.({ siblings: [], reveal: null });
      return;
    }

    // 已命中武装且非低动效：先基于武装前快照构建 prevRects，再消费武装态并取消旧动画。
    const prevRects = new Map<string, HeightMotionRect>();
    for (const item of itemsByKey.values()) {
      const base = armedSnapshot?.get(item.key) ?? item.lastRect;
      prevRects.set(item.key, {
        key: item.key,
        index: item.index,
        top: base.top,
        height: base.height,
      });
    }

    clearArmState();
    cancelAll();

    onMeasureBatch(batch);

    // 虚拟列表已完成当帧重排，读取所有已挂载节点的最终几何位置。
    const nextRects = new Map<string, HeightMotionRect>();
    for (const item of itemsByKey.values()) {
      const measured = readElementRect(item.element, measureRect);
      const rect: HeightMotionRect = {
        key: item.key,
        index: item.index,
        top: measured.top,
        height: measured.height,
      };
      item.lastRect = rect;
      nextRects.set(item.key, rect);
    }

    const plan = planHeightMotionTransitions({
      armed: true,
      triggerIndex,
      prevRects,
      nextRects,
      reducedMotion: false,
      durationMs,
      easing,
    });

    if (plan.siblings.length > 0 || plan.reveal !== null) {
      applyPlan(plan);
    }
    onPlanApplied?.(plan);
  };

  const ObserverCtor = resolveResizeObserverCtor(ResizeObserverCtor);
  const observer: ResizeObserverLike | null = ObserverCtor
    ? new ObserverCtor(handleResizeEntries)
    : null;

  const observeItem = (index: number, key: string, el: HeightMotionElementLike): void => {
    if (disposed) return;

    const existing = itemsByKey.get(key);
    if (existing) {
      if (existing.element === el) {
        existing.index = index;
        existing.lastRect.index = index;
        return;
      }
      observer?.unobserve(existing.element);
      cancelItemAnimations(existing);
      keyByElement.delete(existing.element);
      itemsByKey.delete(key);
    }

    // 若该 DOM 节点曾绑定在另一个 key 上，先解除旧映射避免孤儿记录。
    const previousKeyForEl = keyByElement.get(el);
    if (previousKeyForEl !== undefined && previousKeyForEl !== key) {
      const previousRecord = itemsByKey.get(previousKeyForEl);
      if (previousRecord) {
        cancelItemAnimations(previousRecord);
        itemsByKey.delete(previousKeyForEl);
      }
      keyByElement.delete(el);
    }

    const measured = readElementRect(el, measureRect);
    const record: ObservedItemRecord = {
      key,
      index,
      element: el,
      lastRect: {
        key,
        index,
        top: measured.top,
        height: measured.height,
      },
      initialReported: false,
      flipAnimation: null,
      revealAnimation: null,
    };
    itemsByKey.set(key, record);
    keyByElement.set(el, key);
    observer?.observe(el);
  };

  const measureAllMounted = (): void => {
    if (disposed || itemsByKey.size === 0) return;
    const batch: HeightMotionMeasureEntry[] = [];
    for (const item of itemsByKey.values()) {
      const measured = readElementRect(item.element, measureRect);
      if (!isMeasurableElementRect(item.element, measured)) continue;
      const prevHeight = item.lastRect.height;
      const deltaHeight = measured.height - prevHeight;
      item.lastRect = {
        key: item.key,
        index: item.index,
        top: measured.top,
        height: measured.height,
      };
      item.initialReported = true;
      batch.push({
        key: item.key,
        index: item.index,
        element: item.element,
        prevHeight,
        nextHeight: measured.height,
        deltaHeight: Number.isFinite(deltaHeight) ? deltaHeight : 0,
      });
    }
    if (batch.length === 0) return;
    batch.sort((a, b) => a.index - b.index);
    onMeasureBatch(batch);
  };

  const unobserveItem = (key: string): void => {
    const existing = itemsByKey.get(key);
    if (!existing) return;
    observer?.unobserve(existing.element);
    cancelItemAnimations(existing);
    keyByElement.delete(existing.element);
    itemsByKey.delete(key);
    armedSnapshot?.delete(key);
  };

  const arm = (triggerIndex?: number): void => {
    if (disposed) return;
    const currentNow = now();
    const alreadyArmed =
      isHeightMotionArmed(armedUntilMs, currentNow) && armedSnapshot !== null;
    armedUntilMs = currentNow + armWindowMs;
    if (alreadyArmed) {
      // Preserve the original pre-mutation snapshot if re-armed within the same click/write burst
      // (e.g. capture-phase click + writeTurnFoldOpen's dual folds.write calls after synchronous DOM mutation).
      if (armedTriggerIndex === undefined && triggerIndex !== undefined) {
        armedTriggerIndex = triggerIndex;
      } else if (
        triggerIndex !== undefined &&
        armedTriggerIndex !== undefined &&
        armedTriggerIndex !== triggerIndex
      ) {
        armedTriggerIndex = triggerIndex;
        armedSnapshot = captureCurrentRects();
      }
      return;
    }
    armedTriggerIndex = triggerIndex;
    armedSnapshot = captureCurrentRects();
  };

  const disarm = (): void => {
    clearArmState();
  };

  const isArmed = (nowMs?: number): boolean => {
    if (disposed) return false;
    return isHeightMotionArmed(armedUntilMs, nowMs ?? now());
  };

  const getObservedCount = (): number => itemsByKey.size;

  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    observer?.disconnect();
    cancelAll();
    itemsByKey.clear();
    keyByElement.clear();
    clearArmState();
  };

  return {
    observeItem,
    unobserveItem,
    measureAllMounted,
    arm,
    disarm,
    isArmed,
    cancelAll,
    getObservedCount,
    dispose,
  };
}
