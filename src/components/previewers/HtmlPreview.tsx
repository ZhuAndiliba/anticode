import { ExternalLink, Globe, RefreshCw, ShieldCheck } from "lucide-solid";
import { Show, createMemo, createSignal, type JSX } from "solid-js";
import { Button, EmptyState, ICON_SIZE, IconButton, Pill } from "../ui";
import "./previewers.css";

export type HtmlPreviewFileLike = {
  path: string;
  name?: string;
  mimeType?: string;
};

export type HtmlPreviewLabels = {
  sandboxBadge?: string;
  sandboxTooltip?: string;
  reload?: string;
  openExternal?: string;
  frameTitle?: string;
  emptyTitle?: string;
  emptyDesc?: string;
};

export const DEFAULT_HTML_PREVIEW_LABELS: Required<HtmlPreviewLabels> = {
  sandboxBadge: "隔离沙盒",
  sandboxTooltip: "已启用隔离沙盒（仅允许页面脚本运行，禁止访问宿主环境与本地接口）",
  reload: "刷新预览",
  openExternal: "外部打开",
  frameTitle: "HTML 安全沙盒预览",
  emptyTitle: "HTML 内容为空",
  emptyDesc: "当前文件没有可渲染的 HTML 源码。",
};

export type HtmlPreviewProps = {
  path?: string;
  file?: HtmlPreviewFileLike;
  content?: string | null;
  onOpenExternal?: () => void;
  labels?: HtmlPreviewLabels;
};

function basenameOf(rawPath: string): string {
  const normalized = rawPath.replace(/\\/g, "/");
  const idx = normalized.lastIndexOf("/");
  return idx >= 0 ? normalized.slice(idx + 1) : normalized;
}

/**
 * 受限 HTML 沙盒预览器。
 * 安全红线：仅允许 `sandbox="allow-scripts"`，严禁添加 `allow-same-origin` 或暴露宿主 IPC。
 */
export function HtmlPreview(props: HtmlPreviewProps): JSX.Element {
  const labels = createMemo(() => ({
    ...DEFAULT_HTML_PREVIEW_LABELS,
    ...props.labels,
  }));

  const resolvedPath = createMemo(() => props.path ?? props.file?.path ?? "");
  const displayName = createMemo(() => props.file?.name || basenameOf(resolvedPath()));
  const htmlContent = createMemo(() => (typeof props.content === "string" ? props.content : ""));
  const hasContent = createMemo(() => htmlContent().trim().length > 0);

  // 通过 keyed 重建 iframe 实现强制重载（即使 srcdoc 字符串未变化也能重置页面状态）
  const [reloadNonce, setReloadNonce] = createSignal(0);

  const frameInstance = createMemo(() => {
    if (!hasContent()) return null;
    return {
      nonce: reloadNonce(),
      path: resolvedPath(),
      html: htmlContent(),
    };
  });

  const handleReload = () => {
    setReloadNonce((n) => n + 1);
  };

  return (
    <div class="pv-root">
      <div class="pv-toolbar">
        <div class="pv-toolbar-left">
          <Pill tone="muted" title={labels().sandboxTooltip}>
            <ShieldCheck size={ICON_SIZE.xs} aria-hidden="true" />
            <span>{labels().sandboxBadge}</span>
          </Pill>
          <Show when={displayName()}>
            <span class="pv-toolbar-name" title={resolvedPath()}>
              {displayName()}
            </span>
          </Show>
        </div>

        <div class="pv-toolbar-right">
          <IconButton
            size="sm"
            variant="ghost"
            label={labels().reload}
            disabled={!hasContent()}
            onClick={handleReload}
          >
            <RefreshCw size={ICON_SIZE.sm} aria-hidden="true" />
          </IconButton>

          <Show when={props.onOpenExternal}>
            <Button
              size="sm"
              variant="ghost"
              onClick={() => props.onOpenExternal?.()}
            >
              <ExternalLink size={ICON_SIZE.sm} aria-hidden="true" />
              <span>{labels().openExternal}</span>
            </Button>
          </Show>
        </div>
      </div>

      <Show
        when={frameInstance()}
        keyed
        fallback={
          <div class="pv-center-stage">
            <EmptyState
              icon={<Globe size={ICON_SIZE.lg} aria-hidden="true" />}
              title={labels().emptyTitle}
              description={labels().emptyDesc}
              actions={
                <Show when={props.onOpenExternal}>
                  <Button
                    size="sm"
                    variant="secondary"
                    onClick={() => props.onOpenExternal?.()}
                  >
                    <ExternalLink size={ICON_SIZE.sm} aria-hidden="true" />
                    <span>{labels().openExternal}</span>
                  </Button>
                </Show>
              }
            />
          </div>
        }
      >
        {(instance) => (
          <div class="pv-html-stage">
            <iframe
              class="pv-html-frame"
              title={displayName() ? `${labels().frameTitle} - ${displayName()}` : labels().frameTitle}
              sandbox="allow-scripts"
              referrerPolicy="no-referrer"
              srcdoc={instance.html}
            />
          </div>
        )}
      </Show>
    </div>
  );
}
