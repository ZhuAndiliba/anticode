import {
  AlertTriangle,
  ChevronDown,
  ChevronRight,
  FolderSync,
  Layers,
  Power,
  RefreshCw,
} from "lucide-solid";
import { Show, createSignal } from "solid-js";
import type { OfficialConflict } from "../types";
import { Badge, Button, ICON_SIZE } from "./ui";
import "./OfficialConflictGuide.css";

export type OfficialConflictGuideProps = {
  conflict: OfficialConflict;
  variant?: "card" | "compact";
  stopping?: boolean;
  onRetryShared: () => void | Promise<void>;
  onStopOfficialAndConnect: () => void | Promise<void>;
  onSwitchIsolatedPermanent: () => void | Promise<void>;
  onConnectIsolatedOnce: () => void | Promise<void>;
};

type ConflictActionKey = "retry" | "stop" | "permanent" | "once" | null;

export function OfficialConflictGuide(props: OfficialConflictGuideProps) {
  const [detailsOpen, setDetailsOpen] = createSignal(false);
  const [pendingAction, setPendingAction] = createSignal<ConflictActionKey>(null);

  const isCompact = () => props.variant === "compact";
  const isInsiders = () => props.conflict.appDataDir === "antigravity-insiders";
  const isBusy = () => Boolean(props.stopping) || pendingAction() !== null;
  const isStoppingNow = () => Boolean(props.stopping) || pendingAction() === "stop";
  const canStopOfficial = () => Boolean(props.conflict.canStopProcess && props.conflict.pid);
  const buttonSize = () => (isCompact() ? "sm" : "md");

  async function runAction(key: Exclude<ConflictActionKey, null>, fn: () => void | Promise<void>) {
    if (isBusy()) return;
    setPendingAction(key);
    try {
      await fn();
    } finally {
      setPendingAction(null);
    }
  }

  return (
    <div
      class="ocg-root"
      classList={{
        "ocg-root--compact": isCompact(),
        "ocg-root--card": !isCompact(),
      }}
      role="alert"
    >
      <div class="ocg-header">
        <div class="ocg-header-main">
          <span class="ocg-header-icon" aria-hidden="true">
            <AlertTriangle size={isCompact() ? ICON_SIZE.sm : ICON_SIZE.md} />
          </span>
          <div class="ocg-header-copy">
            <div class="ocg-title-row">
              <strong class="ocg-title">
                {isInsiders()
                  ? "检测到官方 Antigravity Insiders 正在运行"
                  : "检测到官方 Antigravity 正在运行"}
              </strong>
              <Badge tone="warn" class="ocg-proc-badge">
                {props.conflict.process}
                <Show when={props.conflict.pid}>{(pid) => ` · PID ${pid()}`}</Show>
              </Badge>
            </div>
            <p class="ocg-reason">
              当前与官方客户端共用同一份聊天记录目录，为防两边同时写入导致记录损坏，无法同时启动。请选择使用方式：
            </p>
          </div>
        </div>
      </div>

      <div class="ocg-options">
        {/* Option 1: Share history with official client */}
        <div class="ocg-option-card">
          <div class="ocg-option-head">
            <span class="ocg-option-icon" aria-hidden="true">
              <FolderSync size={ICON_SIZE.sm} />
            </span>
            <div class="ocg-option-title-wrap">
              <Badge tone="muted">方案一</Badge>
              <h4 class="ocg-option-title">共用官方聊天记录</h4>
            </div>
          </div>
          <p class="ocg-option-desc">
            与官方共享历史对话和规则，使用 AntiCode 时需先暂停官方。
          </p>
          <div class="ocg-option-actions">
            <Show
              when={canStopOfficial()}
              fallback={
                <Button
                  variant="primary"
                  size={buttonSize()}
                  block={!isCompact()}
                  loading={pendingAction() === "retry"}
                  disabled={isBusy()}
                  onClick={() => void runAction("retry", props.onRetryShared)}
                >
                  <RefreshCw size={ICON_SIZE.sm} />
                  我已关闭官方，重试连接
                </Button>
              }
            >
              <div class="ocg-primary-stack">
                <Button
                  variant="primary"
                  size={buttonSize()}
                  block={!isCompact()}
                  loading={isStoppingNow()}
                  disabled={isBusy()}
                  onClick={() => void runAction("stop", props.onStopOfficialAndConnect)}
                >
                  <Power size={ICON_SIZE.sm} />
                  {isStoppingNow() ? "正在停止官方内核并连接…" : "停止官方后台内核并进入"}
                </Button>
                <span class="ocg-action-hint">仅停止后台引擎进程，不关闭其他窗口</span>
              </div>
              <Button
                variant="secondary"
                size={buttonSize()}
                block={!isCompact()}
                loading={pendingAction() === "retry"}
                disabled={isBusy()}
                onClick={() => void runAction("retry", props.onRetryShared)}
              >
                <RefreshCw size={ICON_SIZE.sm} />
                我已手动关闭，重试连接
              </Button>
            </Show>
          </div>
        </div>

        {/* Option 2: Run side-by-side in isolated directory */}
        <div class="ocg-option-card">
          <div class="ocg-option-head">
            <span class="ocg-option-icon ocg-option-icon--accent" aria-hidden="true">
              <Layers size={ICON_SIZE.sm} />
            </span>
            <div class="ocg-option-title-wrap">
              <Badge tone="accent">方案二</Badge>
              <h4 class="ocg-option-title">和官方同时双开（独立目录）</h4>
            </div>
          </div>
          <p class="ocg-option-desc">
            使用独立数据目录，可随时与官方同时打开互不干扰（聊天记录与官方分开保存）。
          </p>
          <div class="ocg-option-actions">
            <Button
              variant="secondary"
              size={buttonSize()}
              block={!isCompact()}
              loading={pendingAction() === "permanent"}
              disabled={isBusy()}
              onClick={() => void runAction("permanent", props.onSwitchIsolatedPermanent)}
            >
              <Layers size={ICON_SIZE.sm} />
              长期设为独立目录并进入
            </Button>
            <Button
              variant="ghost"
              size={buttonSize()}
              block={!isCompact()}
              loading={pendingAction() === "once"}
              disabled={isBusy()}
              onClick={() => void runAction("once", props.onConnectIsolatedOnce)}
            >
              仅本次临时双开
            </Button>
          </div>
        </div>
      </div>

      <Show when={props.conflict.commandPreview || props.conflict.reason}>
        <div class="ocg-details">
          <button
            type="button"
            class="ocg-details-toggle"
            aria-expanded={detailsOpen()}
            onClick={() => setDetailsOpen((open) => !open)}
          >
            <Show
              when={detailsOpen()}
              fallback={<ChevronRight size={ICON_SIZE.xs} />}
            >
              <ChevronDown size={ICON_SIZE.xs} />
            </Show>
            <span>{detailsOpen() ? "收起进程详情" : "查看进程详情"}</span>
          </button>
          <Show when={detailsOpen()}>
            <div class="ocg-details-body">
              <Show when={props.conflict.commandPreview}>
                {(cmd) => (
                  <code class="ocg-details-cmd" title={cmd()}>
                    {cmd()}
                  </code>
                )}
              </Show>
              <Show when={props.conflict.reason}>
                {(reason) => <p class="ocg-details-reason">{reason()}</p>}
              </Show>
            </div>
          </Show>
        </div>
      </Show>
    </div>
  );
}
