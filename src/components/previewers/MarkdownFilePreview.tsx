import { ExternalLink, FileText } from "lucide-solid";
import { Show, createMemo, type JSX } from "solid-js";
import type { LightboxItem } from "../LightboxModal";
import { MarkdownMessage } from "../MarkdownMessage";
import type { MermaidBlockLabels } from "../MermaidBlock";
import { Badge, Button, EmptyState, ICON_SIZE } from "../ui";
import "./previewers.css";

export type MarkdownFilePreviewFileLike = {
  path: string;
  name?: string;
};

export type MarkdownFilePreviewLabels = {
  markdownBadge?: string;
  statsSummary?: (lines: number, chars: number) => string;
  openExternal?: string;
  emptyTitle?: string;
  emptyDesc?: string;
};

export const DEFAULT_MARKDOWN_FILE_PREVIEW_LABELS: Required<MarkdownFilePreviewLabels> = {
  markdownBadge: "Markdown",
  statsSummary: (lines, chars) => `${lines.toLocaleString()} 行 · ${chars.toLocaleString()} 字符`,
  openExternal: "外部打开",
  emptyTitle: "Markdown 文档为空",
  emptyDesc: "当前文件暂未写入任何内容。",
};

export type MarkdownFilePreviewProps = {
  path?: string;
  file?: MarkdownFilePreviewFileLike;
  content?: string | null;
  project?: string | null;
  onOpenExternal?: () => void;
  onOpenFile?: (path: string, line?: number, endLine?: number) => void;
  onOpenLightbox?: (item: LightboxItem) => void;
  mermaidLabels?: MermaidBlockLabels;
  labels?: MarkdownFilePreviewLabels;
};

function basenameOf(rawPath: string): string {
  const normalized = rawPath.replace(/\\/g, "/");
  const idx = normalized.lastIndexOf("/");
  return idx >= 0 ? normalized.slice(idx + 1) : normalized;
}

/**
 * Markdown 文件阅读预览器：完整复用升级后的 `<MarkdownMessage>`（Mermaid / KaTeX / Lightbox / 文件引用）。
 */
export function MarkdownFilePreview(props: MarkdownFilePreviewProps): JSX.Element {
  const labels = createMemo(() => ({
    ...DEFAULT_MARKDOWN_FILE_PREVIEW_LABELS,
    ...props.labels,
  }));

  const resolvedPath = createMemo(() => props.path ?? props.file?.path ?? "");
  const displayName = createMemo(() => props.file?.name || basenameOf(resolvedPath()));
  const markdownText = createMemo(() => (typeof props.content === "string" ? props.content : ""));
  const hasContent = createMemo(() => markdownText().trim().length > 0);
  const textStats = createMemo(() => {
    const raw = markdownText();
    if (!raw) return { lines: 0, chars: 0 };
    return {
      lines: raw.split(/\r\n|\r|\n/).length,
      chars: raw.length,
    };
  });

  return (
    <div class="pv-root">
      <div class="pv-toolbar">
        <div class="pv-toolbar-left">
          <Badge tone="muted">{labels().markdownBadge}</Badge>
          <Show when={displayName()}>
            <span class="pv-toolbar-name" title={resolvedPath()}>
              {displayName()}
            </span>
          </Show>
        </div>

        <div class="pv-toolbar-right">
          <Show when={hasContent()}>
            <span class="pv-toolbar-meta">
              {labels().statsSummary(textStats().lines, textStats().chars)}
            </span>
          </Show>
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
        when={hasContent()}
        fallback={
          <div class="pv-center-stage">
            <EmptyState
              icon={<FileText size={ICON_SIZE.lg} aria-hidden="true" />}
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
        <div class="pv-scroll">
          <article class="pv-markdown-body">
            <MarkdownMessage
              text={markdownText()}
              project={props.project ?? undefined}
              showActions={false}
              codeCollapseLineThreshold={120}
              onOpenFile={props.onOpenFile ? (p) => props.onOpenFile?.(p) : undefined}
              onOpenFileAtLine={
                props.onOpenFile
                  ? (info) => props.onOpenFile?.(info.path, info.startLine, info.endLine)
                  : undefined
              }
              onOpenLightbox={props.onOpenLightbox}
              mermaidLabels={props.mermaidLabels}
            />
          </article>
        </div>
      </Show>
    </div>
  );
}
