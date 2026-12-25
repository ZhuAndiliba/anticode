import {
  AlertCircle,
  BookOpen,
  Check,
  ChevronDown,
  ChevronUp,
  Copy,
  ExternalLink,
} from "lucide-solid";
import {
  For,
  Match,
  Show,
  Switch,
  createEffect,
  createMemo,
  createSignal,
  onCleanup,
  type JSX,
} from "solid-js";
import { copyText } from "../../lib/clipboard";
import {
  parseNotebook,
  type NotebookCell,
  type NotebookOutput,
} from "../../lib/notebookParse";
import { sanitizeLightboxSvg, type LightboxItem } from "../LightboxModal";
import { MarkdownMessage } from "../MarkdownMessage";
import type { MermaidBlockLabels } from "../MermaidBlock";
import { Badge, Button, EmptyState, ICON_SIZE, IconButton, Pill } from "../ui";
import "./previewers.css";

export type NotebookPreviewFileLike = {
  path: string;
  name?: string;
};

export type NotebookPreviewLabels = {
  parseErrorTitle?: string;
  emptyTitle?: string;
  emptyDesc?: string;
  cellCount?: (total: number, code: number, markdown: number) => string;
  copyCode?: string;
  copied?: string;
  rawBadge?: string;
  stderrBadge?: string;
  htmlSummaryBadge?: string;
  outputImageAlt?: string;
  openLightbox?: string;
  openExternal?: string;
  expandOutput?: (lines: number, chars: number) => string;
  collapseOutput?: string;
};

export const DEFAULT_NOTEBOOK_PREVIEW_LABELS: Required<NotebookPreviewLabels> = {
  parseErrorTitle: "无法解析 Notebook 文件",
  emptyTitle: "空笔记本",
  emptyDesc: "该 .ipynb 文件暂未包含任何单元格。",
  cellCount: (total, code, markdown) => `${total} 个单元格 · ${code} 代码 · ${markdown} Markdown`,
  copyCode: "复制代码",
  copied: "已复制",
  rawBadge: "Raw",
  stderrBadge: "stderr",
  htmlSummaryBadge: "HTML 纯文本摘要",
  outputImageAlt: "Notebook 输出图片",
  openLightbox: "点击放大预览",
  openExternal: "外部打开",
  expandOutput: (lines, chars) =>
    `展开全部输出（${lines.toLocaleString()} 行 · ${chars.toLocaleString()} 字符）`,
  collapseOutput: "收起输出",
};

const OUTPUT_COLLAPSE_MAX_LINES = 24;
const OUTPUT_COLLAPSE_MAX_CHARS = 2000;
const OUTPUT_PREVIEW_LINES = 20;
const OUTPUT_PREVIEW_CHARS = 1800;

export type NotebookPreviewProps = {
  path?: string;
  file?: NotebookPreviewFileLike;
  content?: string | null;
  project?: string | null;
  onOpenExternal?: () => void;
  onOpenLightbox?: (item: LightboxItem) => void;
  onOpenFile?: (path: string, line?: number, endLine?: number) => void;
  mermaidLabels?: MermaidBlockLabels;
  labels?: NotebookPreviewLabels;
};

function basenameOf(rawPath: string): string {
  const normalized = rawPath.replace(/\\/g, "/");
  const idx = normalized.lastIndexOf("/");
  return idx >= 0 ? normalized.slice(idx + 1) : normalized;
}

function NotebookCodeCell(props: {
  cell: NotebookCell;
  language: string;
  notebookName: string;
  project?: string | null;
  onOpenFile?: (path: string, line?: number, endLine?: number) => void;
  onOpenLightbox?: (item: LightboxItem) => void;
  mermaidLabels?: MermaidBlockLabels;
  labels: Required<NotebookPreviewLabels>;
}): JSX.Element {
  const [copied, setCopied] = createSignal(false);
  let copyTimer: number | undefined;

  onCleanup(() => {
    if (copyTimer !== undefined) {
      window.clearTimeout(copyTimer);
      copyTimer = undefined;
    }
  });

  const handleCopy = async () => {
    const ok = await copyText(props.cell.source);
    if (!ok) return;
    setCopied(true);
    if (copyTimer !== undefined) window.clearTimeout(copyTimer);
    copyTimer = window.setTimeout(() => {
      copyTimer = undefined;
      setCopied(false);
    }, 1800);
  };

  const execLabel = createMemo(() => {
    const n = props.cell.executionCount;
    return n === null ? "In [ ]:" : `In [${n}]:`;
  });

  return (
    <div class="pv-nb-cell pv-nb-cell--code">
      <div class="pv-nb-code-card">
        <div class="pv-nb-code-header">
          <div class="pv-nb-code-meta">
            <span class="pv-nb-exec-count">{execLabel()}</span>
            <Badge tone="muted">{props.language}</Badge>
          </div>
          <IconButton
            size="sm"
            variant="ghost"
            label={copied() ? props.labels.copied : props.labels.copyCode}
            onClick={() => void handleCopy()}
          >
            <Show
              when={copied()}
              fallback={<Copy size={ICON_SIZE.sm} aria-hidden="true" />}
            >
              <Check size={ICON_SIZE.sm} aria-hidden="true" />
            </Show>
          </IconButton>
        </div>
        <pre class="pv-nb-code-pre">
          <code>{props.cell.source}</code>
        </pre>
      </div>

      <Show when={props.cell.outputs.length > 0}>
        <div class="pv-nb-outputs">
          <For each={props.cell.outputs}>
            {(output, outIdx) => (
              <NotebookOutputBlock
                output={output}
                cellIndex={props.cell.index}
                outputIndex={outIdx()}
                notebookName={props.notebookName}
                project={props.project}
                onOpenFile={props.onOpenFile}
                onOpenLightbox={props.onOpenLightbox}
                mermaidLabels={props.mermaidLabels}
                labels={props.labels}
              />
            )}
          </For>
        </div>
      </Show>
    </div>
  );
}

function CollapsibleOutputPre(props: {
  text: string;
  class?: string;
  isStderr?: boolean;
  ariaLabel?: string;
  labels: Required<NotebookPreviewLabels>;
}): JSX.Element {
  const [expanded, setExpanded] = createSignal(false);

  createEffect(() => {
    void props.text;
    setExpanded(false);
  });

  const metrics = createMemo(() => {
    const raw = props.text;
    const lines = raw.split(/\r\n|\r|\n/);
    const lineCount = lines.length;
    const charCount = raw.length;
    const isLong = lineCount > OUTPUT_COLLAPSE_MAX_LINES || charCount > OUTPUT_COLLAPSE_MAX_CHARS;
    if (!isLong) {
      return { isLong: false, lineCount, charCount, preview: raw };
    }
    let preview =
      lineCount > OUTPUT_PREVIEW_LINES ? lines.slice(0, OUTPUT_PREVIEW_LINES).join("\n") : raw;
    if (preview.length > OUTPUT_PREVIEW_CHARS) {
      preview = `${preview.slice(0, OUTPUT_PREVIEW_CHARS)}…`;
    } else if (lineCount > OUTPUT_PREVIEW_LINES) {
      preview = `${preview}\n…`;
    }
    return { isLong: true, lineCount, charCount, preview };
  });

  const visibleText = () => (expanded() || !metrics().isLong ? props.text : metrics().preview);

  return (
    <div
      class="pv-nb-out-collapsible"
      classList={{
        "is-collapsed": metrics().isLong && !expanded(),
        "is-stderr": Boolean(props.isStderr),
      }}
    >
      <pre
        class={props.class ?? "pv-nb-out-pre"}
        classList={{ "is-stderr": Boolean(props.isStderr) }}
        aria-label={props.ariaLabel}
      >
        {visibleText()}
      </pre>
      <Show when={metrics().isLong}>
        <button
          type="button"
          class="pv-nb-out-toggle"
          aria-expanded={expanded()}
          onClick={() => setExpanded((prev) => !prev)}
        >
          <Show
            when={expanded()}
            fallback={
              <>
                <ChevronDown size={ICON_SIZE.xs} aria-hidden="true" />
                <span>
                  {props.labels.expandOutput(metrics().lineCount, metrics().charCount)}
                </span>
              </>
            }
          >
            <ChevronUp size={ICON_SIZE.xs} aria-hidden="true" />
            <span>{props.labels.collapseOutput}</span>
          </Show>
        </button>
      </Show>
    </div>
  );
}

function NotebookOutputBlock(props: {
  output: NotebookOutput;
  cellIndex: number;
  outputIndex: number;
  notebookName: string;
  project?: string | null;
  onOpenFile?: (path: string, line?: number, endLine?: number) => void;
  onOpenLightbox?: (item: LightboxItem) => void;
  mermaidLabels?: MermaidBlockLabels;
  labels: Required<NotebookPreviewLabels>;
}): JSX.Element {
  const sanitizedSvg = createMemo(() => {
    if (props.output.kind !== "svg") return "";
    return sanitizeLightboxSvg(props.output.svg);
  });

  const baseTitle = createMemo(() => {
    const prefix = props.notebookName ? `${props.notebookName} · ` : "";
    return `${prefix}Cell ${props.cellIndex + 1} 输出 #${props.outputIndex + 1}`;
  });

  return (
    <Switch>
      <Match when={props.output.kind === "stream" ? props.output : null}>
        {(stream) => (
          <CollapsibleOutputPre
            text={stream().text}
            isStderr={stream().name === "stderr"}
            ariaLabel={stream().name === "stderr" ? props.labels.stderrBadge : undefined}
            labels={props.labels}
          />
        )}
      </Match>

      <Match when={props.output.kind === "text" ? props.output : null}>
        {(txt) => <CollapsibleOutputPre text={txt().text} labels={props.labels} />}
      </Match>

      <Match when={props.output.kind === "markdown" ? props.output : null}>
        {(md) => (
          <div class="pv-nb-out-md">
            <MarkdownMessage
              text={md().text}
              project={props.project ?? undefined}
              showActions={false}
              onOpenFile={props.onOpenFile ? (p) => props.onOpenFile?.(p) : undefined}
              onOpenFileAtLine={
                props.onOpenFile
                  ? (info) => props.onOpenFile?.(info.path, info.startLine, info.endLine)
                  : undefined
              }
              onOpenLightbox={props.onOpenLightbox}
              mermaidLabels={props.mermaidLabels}
            />
          </div>
        )}
      </Match>

      <Match when={props.output.kind === "html" ? props.output : null}>
        {(html) => (
          <div class="pv-nb-out-html-wrap">
            <div class="pv-nb-out-html-head">
              <Badge tone="muted">{props.labels.htmlSummaryBadge}</Badge>
            </div>
            <Show when={html().text}>
              <CollapsibleOutputPre
                text={html().text}
                class="pv-nb-out-html-pre"
                labels={props.labels}
              />
            </Show>
          </div>
        )}
      </Match>

      <Match when={props.output.kind === "image" ? props.output : null}>
        {(img) => (
          <button
            type="button"
            class="pv-nb-out-media-btn"
            classList={{ "is-static": !props.onOpenLightbox }}
            aria-label={props.onOpenLightbox ? props.labels.openLightbox : props.labels.outputImageAlt}
            title={props.onOpenLightbox ? props.labels.openLightbox : undefined}
            onClick={() => {
              if (!props.onOpenLightbox) return;
              const ext = img().mime === "image/jpeg" ? "jpg" : "png";
              props.onOpenLightbox({
                kind: "image",
                src: img().dataUrl,
                alt: props.labels.outputImageAlt,
                title: baseTitle(),
                filename: `cell-${props.cellIndex + 1}-output-${props.outputIndex + 1}.${ext}`,
              });
            }}
          >
            <img
              class="pv-nb-out-img"
              src={img().dataUrl}
              alt={props.labels.outputImageAlt}
            />
          </button>
        )}
      </Match>

      <Match when={props.output.kind === "svg" && sanitizedSvg() ? sanitizedSvg() : null}>
        {(svgMarkup) => (
          <button
            type="button"
            class="pv-nb-out-media-btn"
            classList={{ "is-static": !props.onOpenLightbox }}
            aria-label={props.onOpenLightbox ? props.labels.openLightbox : props.labels.outputImageAlt}
            title={props.onOpenLightbox ? props.labels.openLightbox : undefined}
            onClick={() => {
              if (!props.onOpenLightbox) return;
              props.onOpenLightbox({
                kind: "svg",
                svg: svgMarkup(),
                title: baseTitle(),
                filename: `cell-${props.cellIndex + 1}-output-${props.outputIndex + 1}.svg`,
              });
            }}
          >
            <div class="pv-nb-out-svg" innerHTML={svgMarkup()} />
          </button>
        )}
      </Match>

      <Match when={props.output.kind === "error" ? props.output : null}>
        {(err) => (
          <div class="pv-nb-out-error" role="alert">
            <div class="pv-nb-out-error-title">
              {err().evalue ? `${err().ename}: ${err().evalue}` : err().ename}
            </div>
            <pre class="pv-nb-out-error-tb">{err().traceback}</pre>
          </div>
        )}
      </Match>
    </Switch>
  );
}

/**
 * Jupyter Notebook (`.ipynb`) 只读渲染预览器。
 */
export function NotebookPreview(props: NotebookPreviewProps): JSX.Element {
  const labels = createMemo(() => ({
    ...DEFAULT_NOTEBOOK_PREVIEW_LABELS,
    ...props.labels,
  }));

  const resolvedPath = createMemo(() => props.path ?? props.file?.path ?? "");
  const displayName = createMemo(() => props.file?.name || basenameOf(resolvedPath()));
  const parsed = createMemo(() => parseNotebook(props.content ?? ""));

  const statsSummary = createMemo(() => {
    const res = parsed();
    if (!res.ok) return "";
    return labels().cellCount(res.stats.total, res.stats.code, res.stats.markdown);
  });

  return (
    <div class="pv-root">
      <div class="pv-toolbar">
        <div class="pv-toolbar-left">
          <Show when={parsed().metadata.kernelName}>
            <Pill tone="muted">{parsed().metadata.kernelName}</Pill>
          </Show>
          <Show when={parsed().metadata.language}>
            <Badge tone="muted">{parsed().metadata.language}</Badge>
          </Show>
          <Show when={statsSummary()}>
            <span class="pv-toolbar-meta">{statsSummary()}</span>
          </Show>
        </div>

        <div class="pv-toolbar-right">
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

      <Switch>
        <Match when={!parsed().ok}>
          <div class="pv-center-stage">
            <EmptyState
              icon={<AlertCircle size={ICON_SIZE.lg} aria-hidden="true" />}
              title={labels().parseErrorTitle}
              description={parsed().ok ? "" : (parsed() as { ok: false; error: string }).error}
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
        </Match>

        <Match when={parsed().cells.length === 0}>
          <div class="pv-center-stage">
            <EmptyState
              icon={<BookOpen size={ICON_SIZE.lg} aria-hidden="true" />}
              title={labels().emptyTitle}
              description={labels().emptyDesc}
            />
          </div>
        </Match>

        <Match when={parsed().cells.length > 0}>
          <div class="pv-scroll">
            <div class="pv-nb-list">
              <For each={parsed().cells}>
                {(cell) => (
                  <Switch>
                    <Match when={cell.cellType === "markdown"}>
                      <div class="pv-nb-cell pv-nb-cell--markdown">
                        <MarkdownMessage
                          text={cell.source}
                          project={props.project ?? undefined}
                          showActions={false}
                          onOpenFile={props.onOpenFile ? (p) => props.onOpenFile?.(p) : undefined}
                          onOpenFileAtLine={
                            props.onOpenFile
                              ? (info) => props.onOpenFile?.(info.path, info.startLine, info.endLine)
                              : undefined
                          }
                          onOpenLightbox={props.onOpenLightbox}
                          mermaidLabels={props.mermaidLabels}
                        />
                      </div>
                    </Match>

                    <Match when={cell.cellType === "code"}>
                      <NotebookCodeCell
                        cell={cell}
                        language={parsed().metadata.language}
                        notebookName={displayName()}
                        project={props.project}
                        onOpenFile={props.onOpenFile}
                        onOpenLightbox={props.onOpenLightbox}
                        mermaidLabels={props.mermaidLabels}
                        labels={labels()}
                      />
                    </Match>

                    <Match when={cell.cellType === "raw"}>
                      <div class="pv-nb-cell pv-nb-cell--raw">
                        <div class="pv-nb-raw-card">
                          <div class="pv-nb-code-header">
                            <Badge tone="muted">{labels().rawBadge}</Badge>
                          </div>
                          <pre class="pv-nb-code-pre">
                            <code>{cell.source}</code>
                          </pre>
                        </div>
                      </div>
                    </Match>
                  </Switch>
                )}
              </For>
            </div>
          </div>
        </Match>
      </Switch>
    </div>
  );
}
