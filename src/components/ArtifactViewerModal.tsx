import { invoke } from "../lib/backend";
import { Check, Code2, Copy, Eye, FileCode, FileText, Globe, Image as ImageIcon, Loader2, X } from "lucide-solid";
import { Show, createEffect, createSignal, onCleanup, type JSX } from "solid-js";
import type { LightboxItem } from "./LightboxModal";
import { MarkdownMessage, type FileLinkInfo } from "./MarkdownMessage";
import { Button, ICON_SIZE, IconButton, ModalShell } from "./ui";
import "./ArtifactViewerModal.css";
import { commonText, artifactViewerModalText as zh } from "../locales/zh-CN";
import { copyText } from "../lib/clipboard";
import { isTopmostModal, restoreOverlayFocus } from "../lib/overlayFocus";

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

const IMAGE_EXT_RE = /\.(?:png|jpe?g|webp|gif|svg|bmp|ico)$/i;
const HTML_EXT_RE = /\.html?$/i;

export function isBrainArtifactPath(rawPath: string): boolean {
  const norm = String(rawPath || "")
    .trim()
    .replace(/^file:\/\//i, "")
    .replace(/\\/g, "/");
  return (norm.includes("/.gemini/") || norm.startsWith("~/.gemini/")) && norm.includes("/brain/");
}

export function isImageFilePath(rawPath: string): boolean {
  const clean = String(rawPath || "").trim().split(/[?#]/)[0];
  return IMAGE_EXT_RE.test(clean);
}

export function isHtmlFilePath(rawPath: string): boolean {
  const clean = String(rawPath || "").trim().split(/[?#]/)[0];
  return HTML_EXT_RE.test(clean);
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
  onOpenLightbox?: (item: LightboxItem) => void;
};

export function ArtifactViewerModal(props: ArtifactViewerModalProps): JSX.Element {
  const [loading, setLoading] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);
  const [doc, setDoc] = createSignal<ArtifactFileContent | null>(null);
  const [image, setImage] = createSignal<InlineImageData | null>(null);
  const [htmlPreview, setHtmlPreview] = createSignal<HtmlPreviewContent | null>(null);
  const [htmlViewMode, setHtmlViewMode] = createSignal<"preview" | "source">("preview");
  const [copied, setCopied] = createSignal(false);

  let closeBtnRef: HTMLButtonElement | undefined;

  const isImg = () => Boolean(props.path && isImageFilePath(props.path));
  const isHtml = () => Boolean(props.path && isHtmlFilePath(props.path));
  const canOpenInEditor = () =>
    Boolean(props.onOpenInEditor && props.path && props.project && !isBrainArtifactPath(props.path));
  const titleName = () => {
    const p = props.path ?? "";
    const norm = p.replace(/^file:\/\//i, "").replace(/\\/g, "/");
    return norm.split("/").filter(Boolean).pop() || p;
  };

  createEffect(() => {
    const path = props.path;
    const host = props.host;
    if (!path || !host) {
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
    queueMicrotask(() => {
      const dialogEl = closeBtnRef?.closest('[role="dialog"][aria-modal="true"]') as HTMLElement | null;
      if (!cancelled && props.path && dialogEl && !dialogEl.contains(document.activeElement) && isTopmostModal(dialogEl)) {
        restoreOverlayFocus(closeBtnRef ?? dialogEl);
      }
    });

    if (isImageFilePath(path)) {
      void invoke<InlineImageData>("read_inline_image", {
        host,
        path,
        project: props.project || null,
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
        project: props.project || null,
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
    const text = doc()?.content || htmlPreview()?.rawHtml || props.path || "";
    if (!text) return;
    if (!(await copyText(text))) return;
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1600);
  };

  const isMarkdownDoc = () => /\.md$/i.test(titleName());

  return (
    <ModalShell
      open={Boolean(props.path)}
      onClose={props.onClose}
      size="xl"
      ariaLabel={zh.ariaLabel(titleName())}
      initialFocusRef={() => closeBtnRef}
      backdropClass="artifact-modal-backdrop"
      modalClass={isHtml() ? "artifact-modal-card is-html-preview" : "artifact-modal-card"}
      bodyClass={isHtml() && htmlViewMode() === "preview" ? "artifact-modal-body is-html-stage" : "artifact-modal-body"}
      header={
        <div class="artifact-modal-head">
          <div class="artifact-modal-title-group">
            <span class="artifact-modal-icon">
              <Show
                when={isImg()}
                fallback={
                  <Show when={isHtml()} fallback={<FileText size={ICON_SIZE.md} />}>
                    <Globe size={ICON_SIZE.md} />
                  </Show>
                }
              >
                <ImageIcon size={ICON_SIZE.md} />
              </Show>
            </span>
            <div class="artifact-modal-titles">
              <div class="artifact-modal-name-row">
                <h2 class="ag-modal-title artifact-modal-name">{titleName()}</h2>
                <span class="ag-pill ag-pill--muted artifact-ro-badge">
                  {isHtml() ? "网页预览" : zh.artifactRoBadge}
                </span>
              </div>
              <p class="ag-modal-subtitle artifact-modal-path" title={props.path ?? ""}>
                {props.path}
              </p>
            </div>
          </div>
          <div class="artifact-modal-actions">
            <Show when={htmlPreview()}>
              <Button
                size="md"
                variant="secondary"
                onClick={() =>
                  setHtmlViewMode((m) => (m === "preview" ? "source" : "preview"))
                }
              >
                <Show when={htmlViewMode() === "preview"} fallback={<Eye size={ICON_SIZE.sm} />}>
                  <Code2 size={ICON_SIZE.sm} />
                </Show>
                <span>{htmlViewMode() === "preview" ? "源码" : "预览"}</span>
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
            <Show when={doc() || htmlPreview()}>
              <Button size="md" variant="secondary" onClick={() => void handleCopy()}>
                <Show when={copied()} fallback={<Copy size={ICON_SIZE.sm} />}>
                  <Check size={ICON_SIZE.sm} />
                </Show>
                <span>{copied() ? commonText.copied : zh.span2}</span>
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
      <Show when={loading()}>
        <div class="artifact-modal-state">
          <Loader2 size={ICON_SIZE.lg} class="artifact-spin" />
          <span>{zh.span3}</span>
        </div>
      </Show>

      <Show when={!loading() && error()}>
        {(err) => (
          <div class="artifact-modal-state is-error">
            <span>{zh.span4}{err()}</span>
          </div>
        )}
      </Show>

      <Show when={!loading() && image()}>
        {(img) => (
          <div class="artifact-img-stage">
            <Show
              when={props.onOpenLightbox}
              fallback={<img src={img().dataUrl} alt={titleName()} />}
            >
              <button
                type="button"
                class="artifact-img-zoom-btn"
                aria-label={titleName()}
                title={titleName()}
                onClick={() =>
                  props.onOpenLightbox?.({
                    kind: "image",
                    src: img().dataUrl,
                    alt: titleName(),
                    title: titleName(),
                    filename: titleName(),
                  })
                }
              >
                <img src={img().dataUrl} alt={titleName()} />
              </button>
            </Show>
          </div>
        )}
      </Show>

      <Show when={!loading() && htmlPreview()}>
        {(preview) => (
          <Show
            when={htmlViewMode() === "preview"}
            fallback={<pre class="artifact-raw-pre">{preview().rawHtml}</pre>}
          >
            <iframe
              class="artifact-html-iframe"
              sandbox="allow-scripts"
              title={titleName()}
              src={preview().previewUrl}
            />
          </Show>
        )}
      </Show>

      <Show when={!loading() && doc()}>
        {(d) => (
          <div class="artifact-doc-body">
            <Show when={d().truncated}>
              <div class="artifact-trunc-note">
                {zh.artifactTruncNote}
              </div>
            </Show>
            <Show
              when={isMarkdownDoc()}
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
                onOpenLightbox={props.onOpenLightbox}
              />
            </Show>
          </div>
        )}
      </Show>
    </ModalShell>
  );
}
