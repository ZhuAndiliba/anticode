import { invoke } from "../lib/backend";
import {
  Check,
  ChevronRight,
  Code2,
  Copy,
  Eye,
  FileCode,
  FileText,
  Globe,
  Image as ImageIcon,
  Loader2,
  Maximize2,
  X,
} from "lucide-solid";
import { For, Match, Show, Switch, createEffect, createMemo, createSignal, onCleanup, type JSX } from "solid-js";
import type { LightboxItem } from "./LightboxModal";
import { MarkdownMessage, type FileLinkInfo } from "./MarkdownMessage";
import { Badge, Button, EmptyState, ICON_SIZE, IconButton, ModalShell, Pill, type BadgeTone } from "./ui";
import "./ArtifactViewerModal.css";
import { commonText, artifactViewerModalText as zh } from "../locales/zh-CN";
import { copyText } from "../lib/clipboard";
import { isTopmostModal, restoreOverlayFocus } from "../lib/overlayFocus";
import {
  HTML_FILE_EXT_RE,
  IMAGE_FILE_EXT_RE,
  MARKDOWN_FILE_EXT_RE,
  classifyPreviewKind,
  extractPreviewName,
  isBrainPathNormalized,
  normalizePreviewPath,
  type PreviewEntry,
  type PreviewKind,
} from "../lib/previewHistory";

type ArtifactFileContent = {
  path: string;
  name: string;
  content: string;
  sizeBytes: number;
  truncated: boolean;
};

type InlineImageData = {
  dataUrl: string;
  mimeType: string;
  sizeBytes: number;
  resolvedPath: string;
};

type HtmlPreviewContent = {
  path: string;
  name: string;
  previewUrl: string;
  rawHtml: string;
  sizeBytes: number;
};

const COMPACT_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isBrainArtifactPath(rawPath: string): boolean {
  const norm = String(rawPath || "")
    .trim()
    .replace(/^file:\/\//i, "")
    .replace(/\\/g, "/");
  return isBrainPathNormalized(norm);
}

export function isImageFilePath(rawPath: string): boolean {
  const clean = String(rawPath || "").trim().split(/[?#]/)[0];
  return IMAGE_FILE_EXT_RE.test(clean);
}

export function isHtmlFilePath(rawPath: string): boolean {
  const clean = String(rawPath || "").trim().split(/[?#]/)[0];
  return HTML_FILE_EXT_RE.test(clean);
}

function previewKindLabel(kind: PreviewKind): string {
  switch (kind) {
    case "artifact":
      return "方案/产物";
    case "html":
      return "HTML 预览";
    case "image":
      return "图片";
    case "markdown":
      return "Markdown";
    default:
      return "文本";
  }
}

function previewKindTone(kind: PreviewKind): BadgeTone {
  switch (kind) {
    case "artifact":
      return "accent";
    case "html":
      return "accent";
    default:
      return "muted";
  }
}

function PreviewKindIcon(props: { kind: PreviewKind; size: number }): JSX.Element {
  return (
    <Switch fallback={<FileText size={props.size} />}>
      <Match when={props.kind === "image"}>
        <ImageIcon size={props.size} />
      </Match>
      <Match when={props.kind === "html"}>
        <Globe size={props.size} />
      </Match>
      <Match when={props.kind === "text"}>
        <FileCode size={props.size} />
      </Match>
    </Switch>
  );
}

function formatCompactPreviewPath(rawPath: string): string {
  const norm = normalizePreviewPath(rawPath);
  if (!norm) return "";
  const brainIdx = norm.indexOf("/brain/");
  if (brainIdx >= 0 && isBrainPathNormalized(norm)) {
    const rest = norm.slice(brainIdx + "/brain/".length).split("/").filter(Boolean);
    if (rest.length >= 2 && COMPACT_UUID_RE.test(rest[0])) {
      return `brain/${rest[0].slice(0, 8)}/${rest.slice(1).join("/")}`;
    }
    if (rest.length > 0) {
      return `brain/${rest.join("/")}`;
    }
  }
  const segments = norm.split("/").filter(Boolean);
  if (segments.length <= 3) return norm;
  return `…/${segments.slice(-2).join("/")}`;
}

type PreviewLoaderOptions = {
  host: () => string;
  project: () => string | undefined;
  path: () => string | null;
  onAfterStartLoad?: (isCancelled: () => boolean) => void;
};

function createArtifactPreviewState(options: PreviewLoaderOptions) {
  const [loading, setLoading] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);
  const [doc, setDoc] = createSignal<ArtifactFileContent | null>(null);
  const [image, setImage] = createSignal<InlineImageData | null>(null);
  const [htmlPreview, setHtmlPreview] = createSignal<HtmlPreviewContent | null>(null);
  const [htmlViewMode, setHtmlViewMode] = createSignal<"preview" | "source">("preview");
  const [copied, setCopied] = createSignal(false);

  let copiedTimer: number | undefined;
  onCleanup(() => {
    if (copiedTimer !== undefined) {
      window.clearTimeout(copiedTimer);
      copiedTimer = undefined;
    }
  });

  const normalizedPath = createMemo(() => {
    const p = options.path();
    return p ? normalizePreviewPath(p) : "";
  });

  const titleName = createMemo(() => {
    const p = options.path() ?? "";
    return extractPreviewName(p) || p;
  });

  const previewKind = createMemo<PreviewKind>(() => classifyPreviewKind(options.path() ?? ""));
  const isImg = createMemo(() => Boolean(options.path() && isImageFilePath(options.path()!)));
  const isHtml = createMemo(() => Boolean(options.path() && isHtmlFilePath(options.path()!)));
  const isMarkdownDoc = createMemo(() => MARKDOWN_FILE_EXT_RE.test(titleName()));
  const canCopy = createMemo(() => Boolean(doc() || htmlPreview()));

  createEffect(() => {
    const path = options.path();
    const host = options.host();
    if (!path || !host) {
      setLoading(false);
      setDoc(null);
      setImage(null);
      setHtmlPreview(null);
      setError(null);
      return;
    }

    let cancelled = false;
    setLoading(true);
    setError(null);
    setDoc(null);
    setImage(null);
    setHtmlPreview(null);
    setHtmlViewMode("preview");
    setCopied(false);

    options.onAfterStartLoad?.(() => cancelled);

    if (isImageFilePath(path)) {
      void invoke<InlineImageData>("read_inline_image", {
        host,
        path,
        project: options.project() || null,
      })
        .then((res) => {
          if (!cancelled) setImage(res);
        })
        .catch((err) => {
          if (!cancelled) setError(err instanceof Error ? err.message : String(err));
        })
        .finally(() => {
          if (!cancelled) setLoading(false);
        });
    } else if (isHtmlFilePath(path)) {
      void invoke<HtmlPreviewContent>("read_html_preview", {
        host,
        path,
        project: options.project() || null,
      })
        .then((res) => {
          if (!cancelled) setHtmlPreview(res);
        })
        .catch((err) => {
          if (!cancelled) setError(err instanceof Error ? err.message : String(err));
        })
        .finally(() => {
          if (!cancelled) setLoading(false);
        });
    } else {
      void invoke<ArtifactFileContent>("read_artifact_file", { host, path })
        .then((res) => {
          if (!cancelled) setDoc(res);
        })
        .catch((err) => {
          if (!cancelled) setError(err instanceof Error ? err.message : String(err));
        })
        .finally(() => {
          if (!cancelled) setLoading(false);
        });
    }

    onCleanup(() => {
      cancelled = true;
    });
  });

  const handleCopy = async () => {
    const text = doc()?.content || htmlPreview()?.rawHtml || options.path() || "";
    if (!text) return;
    if (!(await copyText(text))) return;
    setCopied(true);
    if (copiedTimer !== undefined) {
      window.clearTimeout(copiedTimer);
    }
    copiedTimer = window.setTimeout(() => {
      setCopied(false);
      copiedTimer = undefined;
    }, 1600);
  };

  const toggleHtmlViewMode = () => {
    setHtmlViewMode((m) => (m === "preview" ? "source" : "preview"));
  };

  return {
    loading,
    error,
    doc,
    image,
    htmlPreview,
    htmlViewMode,
    copied,
    normalizedPath,
    titleName,
    previewKind,
    isImg,
    isHtml,
    isMarkdownDoc,
    canCopy,
    handleCopy,
    toggleHtmlViewMode,
  };
}

type ArtifactPreviewBodyProps = {
  host: string;
  project?: string;
  titleName: string;
  loading: boolean;
  error: string | null;
  doc: ArtifactFileContent | null;
  image: InlineImageData | null;
  htmlPreview: HtmlPreviewContent | null;
  htmlViewMode: "preview" | "source";
  isMarkdownDoc: boolean;
  variant: "modal" | "pane";
  onOpenFileAtLine?: (info: FileLinkInfo) => void;
  onOpenSwarm?: (target?: string) => void;
  onOpenConversation?: (conversationId: string) => void;
  onOpenCustomization?: (pluginId: string) => void;
  onOpenLightbox?: (item: LightboxItem) => void;
};

function ArtifactPreviewBody(props: ArtifactPreviewBodyProps): JSX.Element {
  return (
    <>
      <Show when={props.loading}>
        <div class="artifact-modal-state">
          <Loader2 size={ICON_SIZE.lg} class="artifact-spin" />
          <span>{zh.span3}</span>
        </div>
      </Show>

      <Show when={!props.loading && props.error}>
        {(err) => (
          <div class="artifact-modal-state is-error">
            <span>{zh.span4}{err()}</span>
          </div>
        )}
      </Show>

      <Show when={!props.loading && props.image}>
        {(img) => (
          <div
            class="artifact-img-stage"
            classList={{ "is-pane": props.variant === "pane" }}
          >
            <Show
              when={props.onOpenLightbox}
              fallback={<img src={img().dataUrl} alt={props.titleName} />}
            >
              <button
                type="button"
                class="artifact-img-zoom-btn"
                aria-label={props.titleName}
                title={props.titleName}
                onClick={() =>
                  props.onOpenLightbox?.({
                    kind: "image",
                    src: img().dataUrl,
                    alt: props.titleName,
                    title: props.titleName,
                    filename: props.titleName,
                  })
                }
              >
                <img src={img().dataUrl} alt={props.titleName} />
              </button>
            </Show>
          </div>
        )}
      </Show>

      <Show when={!props.loading && props.htmlPreview}>
        {(preview) => (
          <Show
            when={props.htmlViewMode === "preview"}
            fallback={<pre class="artifact-raw-pre">{preview().rawHtml}</pre>}
          >
            <iframe
              class="artifact-html-iframe"
              classList={{ "is-pane": props.variant === "pane" }}
              sandbox="allow-scripts"
              title={props.titleName}
              src={preview().previewUrl}
            />
          </Show>
        )}
      </Show>

      <Show when={!props.loading && props.doc}>
        {(d) => (
          <div class="artifact-doc-body">
            <Show when={d().truncated}>
              <div class="artifact-trunc-note">
                {zh.artifactTruncNote}
              </div>
            </Show>
            <Show
              when={props.isMarkdownDoc}
              fallback={<pre class="artifact-raw-pre">{d().content}</pre>}
            >
              <MarkdownMessage
                role="assistant"
                host={props.host}
                project={props.project}
                text={d().content}
                showSuggestions={false}
                showActions={false}
                onOpenFileAtLine={props.onOpenFileAtLine}
                onOpenSwarm={props.onOpenSwarm}
                onOpenConversation={props.onOpenConversation}
                onOpenCustomization={props.onOpenCustomization}
                onOpenLightbox={props.onOpenLightbox}
              />
            </Show>
          </div>
        )}
      </Show>
    </>
  );
}

export type ArtifactViewerModalProps = {
  host: string;
  project?: string;
  path: string | null;
  onClose: () => void;
  onOpenFileAtLine?: (info: FileLinkInfo) => void;
  onOpenInEditor?: (path: string) => void;
  onOpenSwarm?: (target?: string) => void;
  onOpenConversation?: (conversationId: string) => void;
  onOpenCustomization?: (pluginId: string) => void;
  onOpenLightbox?: (item: LightboxItem) => void;
};

export function ArtifactViewerModal(props: ArtifactViewerModalProps): JSX.Element {
  let closeBtnRef: HTMLButtonElement | undefined;

  const state = createArtifactPreviewState({
    host: () => props.host,
    project: () => props.project,
    path: () => props.path,
    onAfterStartLoad: (isCancelled) => {
      queueMicrotask(() => {
        const dialogEl = closeBtnRef?.closest('[role="dialog"][aria-modal="true"]') as HTMLElement | null;
        if (
          !isCancelled() &&
          props.path &&
          dialogEl &&
          !dialogEl.contains(document.activeElement) &&
          isTopmostModal(dialogEl)
        ) {
          restoreOverlayFocus(closeBtnRef ?? dialogEl);
        }
      });
    },
  });

  const canOpenInEditor = () =>
    Boolean(props.onOpenInEditor && props.path && props.project && !isBrainArtifactPath(props.path));

  return (
    <ModalShell
      open={Boolean(props.path)}
      onClose={props.onClose}
      size="xl"
      ariaLabel={zh.ariaLabel(state.titleName())}
      initialFocusRef={() => closeBtnRef}
      backdropClass="artifact-modal-backdrop"
      modalClass={state.isHtml() ? "artifact-modal-card is-html-preview" : "artifact-modal-card"}
      bodyClass={
        state.isHtml() && state.htmlViewMode() === "preview"
          ? "artifact-modal-body is-html-stage"
          : "artifact-modal-body"
      }
      header={
        <div class="artifact-modal-head">
          <div class="artifact-modal-title-group">
            <span class="artifact-modal-icon">
              <PreviewKindIcon kind={state.previewKind()} size={ICON_SIZE.md} />
            </span>
            <div class="artifact-modal-titles">
              <div class="artifact-modal-name-row">
                <h2 class="ag-modal-title artifact-modal-name">{state.titleName()}</h2>
                <span class="ag-pill ag-pill--muted artifact-ro-badge">
                  {state.isHtml() ? "网页预览" : zh.artifactRoBadge}
                </span>
              </div>
              <p class="ag-modal-subtitle artifact-modal-path" title={props.path ?? ""}>
                {props.path}
              </p>
            </div>
          </div>
          <div class="artifact-modal-actions">
            <Show when={state.htmlPreview()}>
              <Button size="md" variant="secondary" onClick={state.toggleHtmlViewMode}>
                <Show when={state.htmlViewMode() === "preview"} fallback={<Eye size={ICON_SIZE.sm} />}>
                  <Code2 size={ICON_SIZE.sm} />
                </Show>
                <span>{state.htmlViewMode() === "preview" ? "源码" : "预览"}</span>
              </Button>
            </Show>
            <Show when={canOpenInEditor()}>
              <Button
                size="md"
                variant="secondary"
                onClick={() => {
                  const p = props.path;
                  if (!p) return;
                  props.onClose();
                  props.onOpenInEditor?.(p);
                }}
              >
                <FileCode size={ICON_SIZE.sm} />
                <span>打开文件</span>
              </Button>
            </Show>
            <Show when={state.canCopy()}>
              <Button size="md" variant="secondary" onClick={() => void state.handleCopy()}>
                <Show when={state.copied()} fallback={<Copy size={ICON_SIZE.sm} />}>
                  <Check size={ICON_SIZE.sm} />
                </Show>
                <span>{state.copied() ? commonText.copied : zh.span2}</span>
              </Button>
            </Show>
            <IconButton
              ref={(el) => {
                closeBtnRef = el;
              }}
              size="md"
              variant="ghost"
              label={commonText.closePreview}
              onClick={props.onClose}
            >
              <X size={ICON_SIZE.md} />
            </IconButton>
          </div>
        </div>
      }
    >
      <ArtifactPreviewBody
        host={props.host}
        project={props.project}
        titleName={state.titleName()}
        loading={state.loading()}
        error={state.error()}
        doc={state.doc()}
        image={state.image()}
        htmlPreview={state.htmlPreview()}
        htmlViewMode={state.htmlViewMode()}
        isMarkdownDoc={state.isMarkdownDoc()}
        variant="modal"
        onOpenFileAtLine={props.onOpenFileAtLine}
        onOpenSwarm={props.onOpenSwarm}
        onOpenConversation={props.onOpenConversation}
        onOpenCustomization={props.onOpenCustomization}
        onOpenLightbox={props.onOpenLightbox}
      />
    </ModalShell>
  );
}

export type ArtifactPreviewPaneProps = {
  host: string;
  project?: string;
  path: string | null;
  recentItems?: readonly PreviewEntry[];
  onSelectPath?: (path: string) => void;
  onClearPath?: () => void;
  onOpenModal?: (path: string) => void;
  onOpenFileAtLine?: (info: FileLinkInfo) => void;
  onOpenInEditor?: (path: string) => void;
  onOpenSwarm?: (target?: string) => void;
  onOpenConversation?: (conversationId: string) => void;
  onOpenCustomization?: (pluginId: string) => void;
  onOpenLightbox?: (item: LightboxItem) => void;
};

export function ArtifactPreviewPane(props: ArtifactPreviewPaneProps): JSX.Element {
  const state = createArtifactPreviewState({
    host: () => props.host,
    project: () => props.project,
    path: () => props.path,
  });

  const recentItems = createMemo(() => props.recentItems ?? []);
  const canOpenInEditor = createMemo(() =>
    Boolean(props.onOpenInEditor && props.path && props.project && !isBrainArtifactPath(props.path)),
  );
  const showRecentStrip = createMemo(() => Boolean(props.path) && recentItems().length > 1);
  const compactPath = createMemo(() => (props.path ? formatCompactPreviewPath(props.path) : ""));

  return (
    <section class="artifact-preview-pane" aria-label={props.path ? zh.ariaLabel(state.titleName()) : "右侧预览面板"}>
      <Show
        when={props.path}
        fallback={
          <Show
            when={recentItems().length > 0}
            fallback={
              <div class="artifact-pane-empty">
                <EmptyState
                  icon={<Eye size={ICON_SIZE.lg} />}
                  title="暂无预览内容"
                  description="点击对话中的方案文档、HTML 网页或文件预览链接，会直接在这里展开，方便边聊边看"
                />
              </div>
            }
          >
            <div class="artifact-pane-recent-view">
              <div class="artifact-pane-recent-head">
                <div class="artifact-pane-recent-title-row">
                  <h3 class="artifact-pane-recent-title">本对话最近产物</h3>
                  <Badge tone="muted">{recentItems().length}</Badge>
                </div>
                <p class="artifact-pane-recent-hint">点击即可在右侧直接预览，无需遮挡聊天区</p>
              </div>
              <div class="artifact-recent-list">
                <For each={recentItems()}>
                  {(item) => (
                    <button
                      type="button"
                      class="ag-card ag-card--interactive artifact-recent-card"
                      title={item.path}
                      onClick={() => props.onSelectPath?.(item.path)}
                    >
                      <span class="artifact-recent-card-icon" aria-hidden="true">
                        <PreviewKindIcon kind={item.kind} size={ICON_SIZE.sm} />
                      </span>
                      <span class="artifact-recent-card-meta">
                        <span class="artifact-recent-card-name">
                          {item.name || extractPreviewName(item.path)}
                        </span>
                        <span class="artifact-recent-card-path">
                          {formatCompactPreviewPath(item.path)}
                        </span>
                      </span>
                      <span class="artifact-recent-card-tail">
                        <Pill tone={previewKindTone(item.kind)}>{previewKindLabel(item.kind)}</Pill>
                        <ChevronRight size={ICON_SIZE.xs} class="artifact-recent-card-arrow" />
                      </span>
                    </button>
                  )}
                </For>
              </div>
            </div>
          </Show>
        }
      >
        <header class="artifact-pane-header">
          <div class="artifact-pane-title-group">
            <span class="artifact-pane-icon" aria-hidden="true">
              <PreviewKindIcon kind={state.previewKind()} size={ICON_SIZE.sm} />
            </span>
            <div class="artifact-pane-titles">
              <div class="artifact-pane-name-row">
                <h3 class="artifact-pane-name" title={props.path ?? ""}>
                  {state.titleName()}
                </h3>
                <Pill tone={previewKindTone(state.previewKind())}>
                  {previewKindLabel(state.previewKind())}
                </Pill>
              </div>
              <p class="artifact-pane-path" title={props.path ?? ""}>
                {compactPath()}
              </p>
            </div>
          </div>

          <div class="artifact-pane-actions">
            <Show when={state.htmlPreview()}>
              <Button
                size="sm"
                variant="secondary"
                title={state.htmlViewMode() === "preview" ? "查看 HTML 源码" : "切换为网页预览"}
                onClick={state.toggleHtmlViewMode}
              >
                <Show when={state.htmlViewMode() === "preview"} fallback={<Eye size={ICON_SIZE.sm} />}>
                  <Code2 size={ICON_SIZE.sm} />
                </Show>
                <span>{state.htmlViewMode() === "preview" ? "源码" : "预览"}</span>
              </Button>
            </Show>

            <Show when={state.canCopy()}>
              <IconButton
                size="sm"
                variant="ghost"
                label={state.copied() ? commonText.copied : zh.span2}
                onClick={() => void state.handleCopy()}
              >
                <Show when={state.copied()} fallback={<Copy size={ICON_SIZE.sm} />}>
                  <Check size={ICON_SIZE.sm} />
                </Show>
              </IconButton>
            </Show>

            <Show when={canOpenInEditor()}>
              <IconButton
                size="sm"
                variant="ghost"
                label="在编辑器中打开"
                onClick={() => {
                  const p = props.path;
                  if (!p) return;
                  props.onOpenInEditor?.(p);
                }}
              >
                <FileCode size={ICON_SIZE.sm} />
              </IconButton>
            </Show>

            <Show when={props.onOpenModal && props.path}>
              <Button
                size="sm"
                variant="secondary"
                class="artifact-pane-expand-btn"
                title="放大弹窗查看"
                aria-label="放大弹窗查看"
                onClick={() => {
                  const p = props.path;
                  if (!p) return;
                  props.onOpenModal?.(p);
                }}
              >
                <Maximize2 size={ICON_SIZE.sm} />
                <span class="artifact-pane-expand-label">放大</span>
              </Button>
            </Show>

            <Show when={props.onClearPath}>
              <IconButton
                size="sm"
                variant="ghost"
                label={commonText.closePreview}
                onClick={() => props.onClearPath?.()}
              >
                <X size={ICON_SIZE.sm} />
              </IconButton>
            </Show>
          </div>
        </header>

        <Show when={showRecentStrip()}>
          <nav class="artifact-pane-recent-bar" aria-label="最近产物">
            <For each={recentItems()}>
              {(item) => {
                const isActive = () => normalizePreviewPath(item.path) === state.normalizedPath();
                return (
                  <button
                    type="button"
                    class="artifact-pane-recent-chip"
                    classList={{ "is-active": isActive() }}
                    aria-current={isActive() ? "true" : undefined}
                    title={item.path}
                    onClick={() => props.onSelectPath?.(item.path)}
                  >
                    <span class="artifact-pane-recent-chip-icon" aria-hidden="true">
                      <PreviewKindIcon kind={item.kind} size={ICON_SIZE.xs} />
                    </span>
                    <span class="artifact-pane-recent-chip-name">
                      {item.name || extractPreviewName(item.path)}
                    </span>
                  </button>
                );
              }}
            </For>
          </nav>
        </Show>

        <div
          class="artifact-pane-body"
          classList={{
            "is-html-stage": state.isHtml() && state.htmlViewMode() === "preview",
          }}
        >
          <ArtifactPreviewBody
            host={props.host}
            project={props.project}
            titleName={state.titleName()}
            loading={state.loading()}
            error={state.error()}
            doc={state.doc()}
            image={state.image()}
            htmlPreview={state.htmlPreview()}
            htmlViewMode={state.htmlViewMode()}
            isMarkdownDoc={state.isMarkdownDoc()}
            variant="pane"
            onOpenFileAtLine={props.onOpenFileAtLine}
            onOpenSwarm={props.onOpenSwarm}
            onOpenConversation={props.onOpenConversation}
            onOpenCustomization={props.onOpenCustomization}
            onOpenLightbox={props.onOpenLightbox}
          />
        </div>
      </Show>
    </section>
  );
}
