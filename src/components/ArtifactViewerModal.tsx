import { invoke } from "@tauri-apps/api/core";
import { Check, Code2, Copy, Eye, FileCode, FileText, Globe, Image as ImageIcon, Loader2, X } from "lucide-solid";
import { Show, createEffect, createMemo, createSignal, onCleanup, type JSX } from "solid-js";
import { Portal } from "solid-js/web";
import { MarkdownMessage, type FileLinkInfo } from "./MarkdownMessage";
import "./ArtifactViewerModal.css";
import { commonText, artifactViewerModalText as zh } from "../locales/zh-CN";
import { copyText } from "../lib/clipboard";
import { isCompositionKey } from "../lib/composerKeyboard";
import {
  captureOverlayTrigger,
  isTopmostModal,
  restoreOverlayFocus,
  trapOverlayTab,
  type FocusTarget,
} from "../lib/overlayFocus";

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
};

export function ArtifactViewerModal(props: ArtifactViewerModalProps): JSX.Element {
  const [loading, setLoading] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);
  const [doc, setDoc] = createSignal<ArtifactFileContent | null>(null);
  const [image, setImage] = createSignal<InlineImageData | null>(null);
  const [htmlPreview, setHtmlPreview] = createSignal<HtmlPreviewContent | null>(null);
  const [htmlViewMode, setHtmlViewMode] = createSignal<"preview" | "source">("preview");
  const [copied, setCopied] = createSignal(false);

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
      if (!cancelled && props.path && cardRef && !cardRef.contains(document.activeElement) && isTopmostModal(cardRef)) {
        restoreOverlayFocus(closeBtnRef ?? cardRef);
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

  let cardRef: HTMLDivElement | undefined;
  let closeBtnRef: HTMLButtonElement | undefined;
  let savedTrigger: FocusTarget | null = null;
  const isOpen = createMemo(() => Boolean(props.path));

  createEffect(() => {
    if (!isOpen()) return;
    savedTrigger = captureOverlayTrigger(savedTrigger, cardRef);
    queueMicrotask(() => {
      if (!isOpen() || !isTopmostModal(cardRef)) return;
      restoreOverlayFocus(closeBtnRef ?? cardRef);
    });
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || isCompositionKey(e) || !isTopmostModal(cardRef)) return;
      if (e.key === "Escape") {
        e.preventDefault();
        props.onClose();
      } else if (cardRef) {
        trapOverlayTab(e, cardRef);
      }
    };
    window.addEventListener("keydown", onKey, true);
    onCleanup(() => {
      window.removeEventListener("keydown", onKey, true);
      queueMicrotask(() => {
        if (!isOpen()) {
          const trigger = savedTrigger;
          savedTrigger = null;
          if (document.activeElement === document.body || !document.activeElement?.isConnected) {
            restoreOverlayFocus(trigger);
          }
        }
      });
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
    <Show when={props.path}>
      <Portal>
        <div
          class="artifact-modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label={zh.ariaLabel(titleName())}
          onClick={(e) => {
            if (e.target === e.currentTarget) props.onClose();
          }}
        >
          <div class="artifact-modal-card" ref={cardRef} tabindex={-1} classList={{ "is-html-preview": isHtml() }}>
            <header class="artifact-modal-head">
              <div class="artifact-modal-title-group">
                <span class="artifact-modal-icon">
                  <Show
                    when={isImg()}
                    fallback={
                      <Show when={isHtml()} fallback={<FileText size={15} />}>
                        <Globe size={15} />
                      </Show>
                    }
                  >
                    <ImageIcon size={15} />
                  </Show>
                </span>
                <div class="artifact-modal-titles">
                  <div class="artifact-modal-name-row">
                    <strong>{titleName()}</strong>
                    <span class="artifact-ro-badge">
                      {isHtml() ? "网页预览" : zh.artifactRoBadge}
                    </span>
                  </div>
                  <span class="artifact-modal-path" title={props.path ?? ""}>
                    {props.path}
                  </span>
                </div>
              </div>
              <div class="artifact-modal-actions">
                <Show when={htmlPreview()}>
                  <button
                    type="button"
                    class="artifact-modal-btn"
                    onClick={() =>
                      setHtmlViewMode((m) => (m === "preview" ? "source" : "preview"))
                    }
                  >
                    <Show when={htmlViewMode() === "preview"} fallback={<Eye size={13} />}>
                      <Code2 size={13} />
                    </Show>
                    <span>{htmlViewMode() === "preview" ? "源码" : "预览"}</span>
                  </button>
                </Show>
                <Show when={canOpenInEditor()}>
                  <button
                    type="button"
                    class="artifact-modal-btn"
                    onClick={() => {
                      const p = props.path;
                      if (!p) return;
                      props.onClose();
                      props.onOpenInEditor?.(p);
                    }}
                  >
                    <FileCode size={13} />
                    <span>打开文件</span>
                  </button>
                </Show>
                <Show when={doc() || htmlPreview()}>
                  <button type="button" class="artifact-modal-btn" onClick={() => void handleCopy()}>
                    <Show when={copied()} fallback={<Copy size={13} />}>
                      <Check size={13} />
                    </Show>
                    <span>{copied() ? commonText.copied : zh.span2}</span>
                  </button>
                </Show>
                <button
                  ref={closeBtnRef}
                  type="button"
                  class="artifact-modal-close"
                  aria-label={commonText.closePreview}
                  onClick={props.onClose}
                >
                  <X size={16} />
                </button>
              </div>
            </header>

            <div class="artifact-modal-body" classList={{ "is-html-stage": isHtml() && htmlViewMode() === "preview" }}>
              <Show when={loading()}>
                <div class="artifact-modal-state">
                  <Loader2 size={18} class="artifact-spin" />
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
                    <img src={img().dataUrl} alt={titleName()} />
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
                      />
                    </Show>
                  </div>
                )}
              </Show>
            </div>
          </div>
        </div>
      </Portal>
    </Show>
  );
}
