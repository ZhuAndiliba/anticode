import { AlertCircle, ArrowLeft, Bot, Loader2, RefreshCw } from "lucide-solid";
import {
  Match,
  Show,
  Switch,
  createEffect,
  createMemo,
  createSignal,
  onCleanup,
  untrack,
  type Accessor,
  type JSX,
} from "solid-js";
import { captureOverlayTrigger, isTopmostModal, restoreOverlayFocus, type FocusTarget } from "../lib/overlayFocus";
import {
  SUBAGENT_LAYER_DURATION_MS,
  beginCloseSubagentLayer,
  createSubagentLayerState,
  finishCloseSubagentLayer,
  getActiveSubagent,
  isSubagentLayerOpen,
  openSubagentLayer,
  prefersReducedMotion,
  resolveSubagentStatusText,
  resolveSubagentStatusTone,
  shouldCloseSubagentOnEscape,
  type SubagentDescriptor,
  type SubagentLayerEntry,
  type SubagentLayerState,
  type SubagentStatusLabels,
} from "../lib/subagentLayer";
import { Button, EmptyState, ICON_SIZE, Pill } from "./ui";
import "./SubagentLayer.css";

export type {
  SubagentBadgeTone,
  SubagentDescriptor,
  SubagentLayerEntry,
  SubagentLayerState,
  SubagentStatus,
} from "../lib/subagentLayer";

export interface SubagentLayerLabels extends SubagentStatusLabels {
  /** 返回主对话按钮文案 */
  backToConversation: string;
  /** 返回按钮快捷键提示 */
  backShortcut: string;
  /** 返回按钮无障碍标题 */
  backAriaLabel: string;
  /** 子智能体缺省标题 */
  defaultTitle: string;
  /** 侧滑层区域无障碍标签 */
  regionAriaLabel: string;
  /** 加载中提示 */
  loading: string;
  /** 空态标题 */
  emptyTitle: string;
  /** 空态说明 */
  emptyDescription: string;
  /** 错误态标题 */
  errorTitle: string;
  /** 错误重试按钮文案 */
  retry: string;
}

export const DEFAULT_SUBAGENT_LAYER_LABELS: SubagentLayerLabels = {
  backToConversation: "返回对话",
  backShortcut: "Esc",
  backAriaLabel: "返回对话 (Esc)",
  defaultTitle: "子智能体",
  regionAriaLabel: "子智能体对话详情",
  loading: "正在加载子智能体记录…",
  emptyTitle: "暂无子智能体记录",
  emptyDescription: "该子智能体尚未产生可展示的消息或工具调用。",
  errorTitle: "无法加载子智能体记录",
  retry: "重试",
  statusRunning: "运行中",
  statusDone: "已完成",
  statusFailed: "执行失败",
  statusCanceled: "已取消",
  statusWaiting: "等待中",
  statusStopping: "正在停止",
  statusKilled: "已结束",
};

export interface SubagentLayerController<T extends SubagentDescriptor = SubagentDescriptor> {
  entry: Accessor<SubagentLayerEntry<T> | null>;
  active: Accessor<T | null>;
  isOpen: Accessor<boolean>;
  open: (item: T) => void;
  close: () => void;
  reset: () => void;
}

/**
 * 可选的 SolidJS 1.9 单层子智能体侧滑控制器。
 * 在已打开一个子智能体时再次调用 `open(other)` 会直接原地替换而不叠多层栈，
 * 调用 `close()` 始终一步退场返回主对话。
 */
export function createSubagentLayerController<
  T extends SubagentDescriptor = SubagentDescriptor,
>(options?: { transitionDurationMs?: number }): SubagentLayerController<T> {
  const [state, setState] = createSignal<SubagentLayerState<T>>(createSubagentLayerState<T>());
  let closeTimer: ReturnType<typeof setTimeout> | null = null;

  const clearTimer = () => {
    if (closeTimer !== null) {
      window.clearTimeout(closeTimer);
      closeTimer = null;
    }
  };

  onCleanup(clearTimer);

  const open = (item: T) => {
    clearTimer();
    setState((prev) => openSubagentLayer(prev, item));
  };

  const close = () => {
    const current = state().entry;
    if (!current || current.leaving) return;
    clearTimer();
    const leavingKey = current.key;
    setState((prev) => beginCloseSubagentLayer(prev));

    const duration = prefersReducedMotion()
      ? 0
      : (options?.transitionDurationMs ?? SUBAGENT_LAYER_DURATION_MS);

    if (duration <= 0) {
      setState((prev) => finishCloseSubagentLayer(prev, leavingKey));
      return;
    }

    closeTimer = window.setTimeout(() => {
      closeTimer = null;
      setState((prev) => finishCloseSubagentLayer(prev, leavingKey));
    }, duration);
  };

  const reset = () => {
    clearTimer();
    setState(createSubagentLayerState<T>());
  };

  const entry = createMemo(() => state().entry);
  const active = createMemo(() => getActiveSubagent(state()));
  const isOpen = createMemo(() => isSubagentLayerOpen(state()));

  return { entry, active, isOpen, open, close, reset };
}

export interface SubagentLayerRenderControls<T extends SubagentDescriptor = SubagentDescriptor> {
  /** 一步关闭侧滑层返回主对话 */
  close: () => void;
  /** 在子智能体内部点击另一个子智能体时原地替换当前层（绝不叠多层栈） */
  replace: (next: T) => void;
}

export interface SubagentLayerProps<T extends SubagentDescriptor = SubagentDescriptor> {
  /** 当前激活的子智能体；设为 null / undefined 时平滑退场关闭 */
  subagent: T | null | undefined;
  /** 关闭返回主对话回调（点击返回按钮或按下受保护的 Esc 时触发） */
  onClose: () => void;
  /** 可选：在子智能体内部切换到另一个子智能体时的受控回调（直接原地替换） */
  onSelectSubagent?: (next: T) => void;
  /** 可选：文案覆写（接入 src/locales/zh-CN.ts 时传入） */
  labels?: Partial<SubagentLayerLabels>;
  /** 可选：内置加载态 */
  loading?: boolean;
  /** 可选：内置错误态文案 */
  error?: string | null;
  /** 可选：内置空态开关 */
  empty?: boolean;
  /** 可选：错误态重试回调 */
  onRetry?: () => void;
  /** 可选：自定义加载态内容 */
  loadingFallback?: JSX.Element;
  /** 可选：自定义错误态内容 */
  errorFallback?: JSX.Element;
  /** 可选：自定义空态内容 */
  emptyFallback?: JSX.Element;
  /** 可选：顶部栏右侧附加操作位（保持极简） */
  headerActions?: JSX.Element;
  /** 可选：自定义主内容区（支持静态 JSX 或响应式 render prop） */
  children?:
    | JSX.Element
    | ((subagent: Accessor<T>, controls: SubagentLayerRenderControls<T>) => JSX.Element);
  /** 可选：覆盖进出场动画时长（毫秒，默认 300ms） */
  transitionDurationMs?: number;
  /** 可选：自定义附加类名 */
  class?: string;
  /** 可选：滚动内容区附加类名 */
  bodyClass?: string;
  /** 可选：获取内部滚动容器引用 */
  scrollRef?: (el: HTMLDivElement) => void;
}

export interface SubagentUnderlayProps {
  /** 是否正被子智能体侧滑层覆盖（true 时左移淡出并设 inert，保留原 DOM 与滚动位置） */
  covered: boolean;
  class?: string;
  children?: JSX.Element;
}

/**
 * 主对话底层包装器：放在 `.conversation-stage` 内包住主对话列表，
 * 打开子智能体时左移淡出并设 `inert`，绝不卸载主对话 DOM，完整保留滚动条位置。
 */
export function SubagentUnderlay(props: SubagentUnderlayProps): JSX.Element {
  return (
    <div
      class={props.class ? `ag-subagent-underlay ${props.class}` : "ag-subagent-underlay"}
      classList={{ "is-covered": props.covered }}
      inert={props.covered}
    >
      {props.children}
    </div>
  );
}

/**
 * 单层子智能体侧滑视图组件（100% SolidJS 1.9 原生实现）。
 * - 放在 `.conversation-stage` 内与主对话层（`.ag-subagent-underlay`）并列叠放；
 * - 同一时刻仅存在一个子智能体层，切到另一个子智能体时直接原地替换，返回始终一步回主对话；
 * - 内置打开触发焦点捕获、退场微任务焦点归还、智能 Esc 返回保护与双低动效兼容。
 */
export function SubagentLayer<T extends SubagentDescriptor = SubagentDescriptor>(
  props: SubagentLayerProps<T>,
): JSX.Element {
  const [layerState, setLayerState] = createSignal<SubagentLayerState<T>>(
    createSubagentLayerState<T>(),
  );

  let layerEl: HTMLElement | undefined;
  let backBtnEl: HTMLButtonElement | undefined;
  let savedTrigger: FocusTarget | null = null;
  let closeTimer: ReturnType<typeof setTimeout> | null = null;
  let disposed = false;

  const labels = createMemo<SubagentLayerLabels>(() => ({
    ...DEFAULT_SUBAGENT_LAYER_LABELS,
    ...(props.labels ?? {}),
  }));

  const clearCloseTimer = () => {
    if (closeTimer !== null) {
      window.clearTimeout(closeTimer);
      closeTimer = null;
    }
  };

  const restoreTriggerAfterClose = () => {
    const trigger = savedTrigger;
    savedTrigger = null;
    if (!trigger) return;
    queueMicrotask(() => {
      if (disposed || isSubagentLayerOpen(layerState())) return;
      const active = typeof document !== "undefined" ? document.activeElement : null;
      const body = typeof document !== "undefined" ? document.body : null;
      const focusStillUnclaimed =
        !active
        || active === body
        || Boolean(layerEl && layerEl.contains(active));
      if (focusStillUnclaimed) {
        restoreOverlayFocus(trigger);
      }
    });
  };

  const finishLeave = (leavingKey: number) => {
    let closedNow = false;
    setLayerState((prev) => {
      const next = finishCloseSubagentLayer(prev, leavingKey);
      if (next !== prev && next.entry === null) {
        closedNow = true;
      }
      return next;
    });
    if (closedNow) {
      restoreTriggerAfterClose();
    }
  };

  onCleanup(() => {
    disposed = true;
    clearCloseTimer();
    savedTrigger = null;
  });

  // 将受控 props.subagent 同步到单层状态机（原地替换 / 平滑退场 / 同 id 无重挂载刷新）
  createEffect(() => {
    const nextItem = props.subagent ?? null;
    if (nextItem) {
      clearCloseTimer();
      const prev = untrack(layerState);
      if (!isSubagentLayerOpen(prev)) {
        savedTrigger = captureOverlayTrigger(savedTrigger, layerEl);
      }
      setLayerState((state) => openSubagentLayer(state, nextItem));
      return;
    }

    const prev = untrack(layerState);
    const current = prev.entry;
    if (!current || current.leaving) return;

    clearCloseTimer();
    const leavingKey = current.key;
    setLayerState((state) => beginCloseSubagentLayer(state));

    const duration = prefersReducedMotion()
      ? 0
      : (props.transitionDurationMs ?? SUBAGENT_LAYER_DURATION_MS);

    if (duration <= 0) {
      finishLeave(leavingKey);
      return;
    }

    closeTimer = window.setTimeout(() => {
      closeTimer = null;
      finishLeave(leavingKey);
    }, duration);
  });

  // 仅当层版本 key 变化时重新挂载层 DOM，避免同 id 流式数据刷新导致动画重播或滚动条丢失
  const layerKey = createMemo(() => layerState().entry?.key ?? null);
  const currentEntry = createMemo(() => layerState().entry);
  const isOpen = createMemo(() => isSubagentLayerOpen(layerState()));
  const isLeaving = createMemo(() => Boolean(currentEntry()?.leaving));

  // 新层滑入（含首次打开与原地替换）时将焦点平滑移至顶部返回按钮
  createEffect(() => {
    const key = layerKey();
    if (key === null) return;
    queueMicrotask(() => {
      if (disposed || !isOpen() || layerKey() !== key || !layerEl) return;
      if (!isTopmostModal(layerEl)) return;
      const active = document.activeElement;
      if (!active || active === document.body || !layerEl.contains(active)) {
        restoreOverlayFocus(backBtnEl ?? layerEl);
      }
    });
  });

  // 智能 Esc 返回保护：仅在打开态监听，冒泡阶段尊重弹窗/菜单/非空输入框/IME
  createEffect(() => {
    if (!isOpen()) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (
        !shouldCloseSubagentOnEscape({
          isOpen: isOpen(),
          event,
          activeElement: document.activeElement as HTMLElement | null,
          document,
          container: layerEl ?? null,
          isTopmost: layerEl ? isTopmostModal(layerEl) : true,
        })
      ) {
        return;
      }
      event.preventDefault();
      props.onClose();
    };
    window.addEventListener("keydown", handleKeyDown);
    onCleanup(() => {
      window.removeEventListener("keydown", handleKeyDown);
    });
  });

  const handleReplace = (next: T) => {
    if (props.onSelectSubagent) {
      props.onSelectSubagent(next);
      return;
    }
    clearCloseTimer();
    setLayerState((state) => openSubagentLayer(state, next));
  };

  const renderControls: SubagentLayerRenderControls<T> = {
    close: () => props.onClose(),
    replace: handleReplace,
  };

  return (
    <Show when={layerKey()} keyed>
      {(_key) => {
        let lastItem: T = untrack(() => currentEntry()!.item);
        const currentItem = createMemo<T>(() => {
          const entry = currentEntry();
          if (entry) {
            lastItem = entry.item;
          }
          return lastItem;
        });
        const title = createMemo(() => {
          const raw = currentItem().title?.trim();
          return raw || labels().defaultTitle;
        });
        const statusText = createMemo(() => {
          const item = currentItem();
          const custom = item.statusLabel?.trim();
          if (custom) return custom;
          return resolveSubagentStatusText(item.status, labels());
        });
        const statusTone = createMemo(() => resolveSubagentStatusTone(currentItem().status));
        const isRunning = createMemo(() => {
          const s = (currentItem().status ?? "").trim().toLowerCase();
          return s === "running" || s === "working";
        });

        return (
          <section
            ref={(el) => {
              layerEl = el;
            }}
            role="region"
            aria-label={`${labels().regionAriaLabel}：${title()}`}
            tabIndex={-1}
            class={props.class ? `ag-subagent-layer ${props.class}` : "ag-subagent-layer"}
            classList={{ "is-leaving": isLeaving() }}
            inert={isLeaving()}
          >
            <header class="ag-subagent-header">
              <div class="ag-subagent-header-inner">
                <div class="ag-subagent-header-main">
                  <Button
                    ref={(el) => {
                      backBtnEl = el;
                    }}
                    size="sm"
                    variant="secondary"
                    class="ag-subagent-back-btn"
                    title={labels().backAriaLabel}
                    aria-label={labels().backAriaLabel}
                    onClick={() => props.onClose()}
                  >
                    <ArrowLeft size={ICON_SIZE.sm} aria-hidden="true" />
                    <span>{labels().backToConversation}</span>
                    <kbd class="ag-subagent-kbd" aria-hidden="true">
                      {labels().backShortcut}
                    </kbd>
                  </Button>

                  <div class="ag-subagent-title-group">
                    <h2 class="ag-subagent-title" title={currentItem().subtitle || title()}>
                      {title()}
                    </h2>
                  </div>
                </div>

                <div class="ag-subagent-meta">
                  <Show when={statusText()}>
                    {(text) => (
                      <Pill
                        tone={statusTone()}
                        class="ag-subagent-status-pill"
                        classList={{ "is-running": isRunning() }}
                      >
                        <span class="ag-subagent-status-dot" aria-hidden="true" />
                        <span>{text()}</span>
                      </Pill>
                    )}
                  </Show>
                  <Show when={currentItem().model?.trim()}>
                    {(model) => (
                      <Pill tone="muted" class="ag-subagent-model-pill" title={model()}>
                        {model()}
                      </Pill>
                    )}
                  </Show>
                  <Show when={currentItem().duration?.trim()}>
                    {(duration) => <span class="ag-subagent-duration">{duration()}</span>}
                  </Show>
                  <Show when={props.headerActions}>{props.headerActions}</Show>
                </div>
              </div>
            </header>

            <div
              class={props.bodyClass ? `ag-subagent-scroll ${props.bodyClass}` : "ag-subagent-scroll"}
              ref={(el) => props.scrollRef?.(el)}
            >
              <div class="ag-subagent-body">
                <Switch
                  fallback={
                    typeof props.children === "function"
                      ? props.children(currentItem, renderControls)
                      : props.children
                  }
                >
                  <Match when={props.loading}>
                    <Show
                      when={props.loadingFallback}
                      fallback={
                        <div class="ag-subagent-state" role="status" aria-live="polite">
                          <div class="ag-subagent-loading-row">
                            <Loader2 size={ICON_SIZE.sm} class="ag-subagent-spinner" aria-hidden="true" />
                            <span>{labels().loading}</span>
                          </div>
                        </div>
                      }
                    >
                      {props.loadingFallback}
                    </Show>
                  </Match>

                  <Match when={Boolean(props.error && props.error.trim())}>
                    <Show
                      when={props.errorFallback}
                      fallback={
                        <div class="ag-subagent-state" role="alert">
                          <div class="ag-subagent-error-card">
                            <AlertCircle
                              size={ICON_SIZE.lg}
                              class="ag-subagent-error-icon"
                              aria-hidden="true"
                            />
                            <h3 class="ag-subagent-error-title">{labels().errorTitle}</h3>
                            <p class="ag-subagent-error-message">{props.error}</p>
                            <Show when={props.onRetry}>
                              <Button
                                size="sm"
                                variant="secondary"
                                onClick={() => props.onRetry?.()}
                              >
                                <RefreshCw size={ICON_SIZE.sm} aria-hidden="true" />
                                <span>{labels().retry}</span>
                              </Button>
                            </Show>
                          </div>
                        </div>
                      }
                    >
                      {props.errorFallback}
                    </Show>
                  </Match>

                  <Match when={props.empty}>
                    <Show
                      when={props.emptyFallback}
                      fallback={
                        <div class="ag-subagent-state">
                          <EmptyState
                            icon={<Bot size={ICON_SIZE.lg} aria-hidden="true" />}
                            title={labels().emptyTitle}
                            description={labels().emptyDescription}
                          />
                        </div>
                      }
                    >
                      {props.emptyFallback}
                    </Show>
                  </Match>
                </Switch>
              </div>
            </div>
          </section>
        );
      }}
    </Show>
  );
}
