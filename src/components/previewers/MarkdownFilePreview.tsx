import { FileText } from "lucide-solid";
import { Show, createMemo, type JSX } from "solid-js";
import type { LightboxItem } from "../LightboxModal";
import { MarkdownMessage } from "../MarkdownMessage";
import type { MermaidBlockLabels } from "../MermaidBlock";
import { EmptyState, ICON_SIZE } from "../ui";
import "./previewers.css";

export type MarkdownFilePreviewFileLike = {
  path: string;
  name?: string;
};

export type MarkdownFilePreviewLabels = {
  emptyTitle?: string;
  emptyDesc?: string;
};

export const DEFAULT_MARKDOWN_FILE_PREVIEW_LABELS: Required<MarkdownFilePreviewLabels> = {
  emptyTitle: "Markdown 文档为空",
  emptyDesc: "当前文件暂未写入任何内容。",
};

export type MarkdownFilePreviewProps = {
  path?: string;
  file?: MarkdownFilePreviewFileLike;
  content?: string | null;
  project?: string | null;
  onOpenFile?: (path: string, line?: number, endLine?: number) => void;
  onOpenLightbox?: (item: LightboxItem) => void;
  mermaidLabels?: MermaidBlockLabels;
  labels?: MarkdownFilePreviewLabels;
};

/**
 * Markdown 文件阅读预览器：完整复用升级后的 `<MarkdownMessage>`（Mermaid / KaTeX / Lightbox / 文件引用）。
 */
export function MarkdownFilePreview(props: MarkdownFilePreviewProps): JSX.Element {
  const labels = createMemo(() => ({
    ...DEFAULT_MARKDOWN_FILE_PREVIEW_LABELS,
    ...props.labels,
  }));

  const markdownText = createMemo(() => (typeof props.content === "string" ? props.content : ""));
  const hasContent = createMemo(() => markdownText().trim().length > 0);

  return (
    <div class="pv-root">
      <Show
        when={hasContent()}
        fallback={
          <div class="pv-center-stage">
            <EmptyState
              icon={<FileText size={ICON_SIZE.lg} aria-hidden="true" />}
              title={labels().emptyTitle}
              description={labels().emptyDesc}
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
