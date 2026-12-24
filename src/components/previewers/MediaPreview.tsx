import {
  AlertCircle,
  ExternalLink,
  FileText,
  Film,
  Image as ImageIcon,
  Maximize2,
  Music,
} from "lucide-solid";
import {
  Match,
  Show,
  Switch,
  createEffect,
  createMemo,
  createSignal,
  onCleanup,
  type JSX,
} from "solid-js";
import { sanitizeLightboxSvg, type LightboxItem } from "../LightboxModal";
import { Badge, Button, Card, EmptyState, ICON_SIZE, IconButton } from "../ui";
import "./previewers.css";

export type MediaKind = "image" | "audio" | "video" | "pdf" | "unknown";

export type MediaPreviewFileLike = {
  path: string;
  name?: string;
  mimeType?: string;
};

export type MediaPreviewLabels = {
  imageBadge?: string;
  audioBadge?: string;
  videoBadge?: string;
  pdfBadge?: string;
  zoomHint?: string;
  openLightbox?: string;
  openExternal?: string;
  pdfFrameTitle?: string;
  loadErrorTitle?: string;
  loadErrorDesc?: string;
  unsupportedTitle?: string;
  unsupportedDesc?: string;
  emptySourceTitle?: string;
  emptySourceDesc?: string;
};

export const DEFAULT_MEDIA_PREVIEW_LABELS: Required<MediaPreviewLabels> = {
  imageBadge: "图片",
  audioBadge: "音频",
  videoBadge: "视频",
  pdfBadge: "PDF",
  zoomHint: "点击放大预览",
  openLightbox: "放大预览",
  openExternal: "外部打开",
  pdfFrameTitle: "PDF 文档预览",
  loadErrorTitle: "媒体文件加载失败",
  loadErrorDesc: "当前预览无法解码该文件，可尝试使用系统默认应用打开。",
  unsupportedTitle: "暂不支持预览此媒体格式",
  unsupportedDesc: "请使用系统默认应用打开该文件。",
  emptySourceTitle: "暂无可预览的媒体内容",
  emptySourceDesc: "未获取到媒体资源地址或内容数据。",
};

export type MediaPreviewProps = {
  path?: string;
  file?: MediaPreviewFileLike;
  /** 可选文本源（如 `.svg` 源码） */
  content?: string | null;
  /** 可选媒体 URL（支持 data: / blob: / asset: / http(s):） */
  binaryUrl?: string | null;
  /** 可选原始字节（无 binaryUrl 时自动转为 ObjectURL 并在卸载时释放） */
  binaryData?: Uint8Array | null;
  mimeType?: string | null;
  onOpenExternal?: () => void;
  onOpenLightbox?: (item: LightboxItem) => void;
  labels?: MediaPreviewLabels;
};

const IMAGE_EXTS = new Set(["png", "jpg", "jpeg", "gif", "webp", "bmp", "ico", "avif", "svg"]);
const AUDIO_EXTS = new Set(["mp3", "wav", "ogg", "flac", "m4a", "aac"]);
const VIDEO_EXTS = new Set(["mp4", "webm", "mov", "ogv"]);

const EXT_TO_MIME: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  bmp: "image/bmp",
  ico: "image/x-icon",
  avif: "image/avif",
  svg: "image/svg+xml",
  mp3: "audio/mpeg",
  wav: "audio/wav",
  ogg: "audio/ogg",
  flac: "audio/flac",
  m4a: "audio/mp4",
  aac: "audio/aac",
  mp4: "video/mp4",
  webm: "video/webm",
  mov: "video/quicktime",
  ogv: "video/ogg",
  pdf: "application/pdf",
};

function basenameOf(rawPath: string): string {
  const normalized = rawPath.replace(/\\/g, "/");
  const idx = normalized.lastIndexOf("/");
  return idx >= 0 ? normalized.slice(idx + 1) : normalized;
}

function extOf(rawPath: string): string {
  const base = basenameOf(rawPath);
  const dot = base.lastIndexOf(".");
  if (dot <= 0 || dot === base.length - 1) return "";
  return base.slice(dot + 1).toLowerCase();
}

export function detectMediaKind(path: string, mimeType?: string | null): MediaKind {
  const mime = (mimeType ?? "").trim().toLowerCase();
  if (mime.startsWith("image/")) return "image";
  if (mime.startsWith("audio/")) return "audio";
  if (mime.startsWith("video/")) return "video";
  if (mime === "application/pdf") return "pdf";

  const ext = extOf(path);
  if (IMAGE_EXTS.has(ext)) return "image";
  if (AUDIO_EXTS.has(ext)) return "audio";
  if (VIDEO_EXTS.has(ext)) return "video";
  if (ext === "pdf") return "pdf";
  return "unknown";
}

function inferMimeType(path: string, explicit?: string | null): string {
  const clean = (explicit ?? "").trim();
  if (clean) return clean;
  const ext = extOf(path);
  return EXT_TO_MIME[ext] ?? "application/octet-stream";
}

export function MediaPreview(props: MediaPreviewProps): JSX.Element {
  const labels = createMemo(() => ({
    ...DEFAULT_MEDIA_PREVIEW_LABELS,
    ...props.labels,
  }));

  const resolvedPath = createMemo(() => props.path ?? props.file?.path ?? "");
  const displayName = createMemo(() => props.file?.name || basenameOf(resolvedPath()));
  const resolvedMime = createMemo(() => inferMimeType(resolvedPath(), props.mimeType ?? props.file?.mimeType));
  const mediaKind = createMemo<MediaKind>(() => detectMediaKind(resolvedPath(), props.mimeType ?? props.file?.mimeType));

  const isSvgText = createMemo(() => {
    const ext = extOf(resolvedPath());
    const mime = resolvedMime().toLowerCase();
    return (ext === "svg" || mime.includes("svg")) && typeof props.content === "string" && props.content.trim().length > 0;
  });

  const sanitizedSvgSource = createMemo(() => {
    if (!isSvgText()) return "";
    return sanitizeLightboxSvg(props.content ?? "");
  });

  // 仅当由本组件内部创建 ObjectURL 时负责在变更与卸载阶段 revoke，避免误释放外部传入 URL
  const [ownedObjectUrl, setOwnedObjectUrl] = createSignal<string | null>(null);

  createEffect(() => {
    const externalUrl = props.binaryUrl?.trim();
    if (externalUrl) {
      setOwnedObjectUrl(null);
      return;
    }

    const svg = sanitizedSvgSource();
    if (svg) {
      const blob = new Blob([svg], { type: "image/svg+xml;charset=utf-8" });
      const created = URL.createObjectURL(blob);
      setOwnedObjectUrl(created);
      onCleanup(() => URL.revokeObjectURL(created));
      return;
    }

    const bytes = props.binaryData;
    if (bytes && bytes.byteLength > 0) {
      // 拷贝到独立 ArrayBuffer 以兼容严格 TypeScript BlobPart 类型约束
      const copy = new Uint8Array(bytes.byteLength);
      copy.set(bytes);
      const blob = new Blob([copy], { type: resolvedMime() });
      const created = URL.createObjectURL(blob);
      setOwnedObjectUrl(created);
      onCleanup(() => URL.revokeObjectURL(created));
      return;
    }

    setOwnedObjectUrl(null);
  });

  const resolvedUrl = createMemo<string | null>(() => {
    const externalUrl = props.binaryUrl?.trim();
    if (externalUrl) return externalUrl;
    return ownedObjectUrl();
  });

  const [dims, setDims] = createSignal<string | null>(null);
  const [loadFailed, setLoadFailed] = createSignal(false);

  // 资源切换时重置尺寸和失败状态
  createEffect(() => {
    void resolvedPath();
    void resolvedUrl();
    void sanitizedSvgSource();
    setDims(null);
    setLoadFailed(false);
  });

  const badgeLabel = createMemo(() => {
    switch (mediaKind()) {
      case "image":
        return labels().imageBadge;
      case "audio":
        return labels().audioBadge;
      case "video":
        return labels().videoBadge;
      case "pdf":
        return labels().pdfBadge;
      default:
        return "";
    }
  });

  const canOpenLightbox = createMemo(() => {
    if (mediaKind() !== "image" || !props.onOpenLightbox || loadFailed()) return false;
    return Boolean(resolvedUrl() || sanitizedSvgSource());
  });

  const handleOpenLightbox = () => {
    if (!canOpenLightbox() || !props.onOpenLightbox) return;
    const name = displayName() || undefined;
    const svg = sanitizedSvgSource();
    if (svg) {
      props.onOpenLightbox({
        kind: "svg",
        svg,
        title: name,
        filename: name,
      });
      return;
    }
    const url = resolvedUrl();
    if (url) {
      props.onOpenLightbox({
        kind: "image",
        src: url,
        alt: name,
        title: name,
        filename: name,
      });
    }
  };

  const renderExternalButton = (variant: "ghost" | "secondary" = "ghost") => (
    <Show when={props.onOpenExternal}>
      <Button
        size="sm"
        variant={variant}
        onClick={() => props.onOpenExternal?.()}
      >
        <ExternalLink size={ICON_SIZE.sm} aria-hidden="true" />
        <span>{labels().openExternal}</span>
      </Button>
    </Show>
  );

  return (
    <div class="pv-root">
      <div class="pv-toolbar">
        <div class="pv-toolbar-left">
          <Show when={badgeLabel()}>
            <Badge tone="muted">{badgeLabel()}</Badge>
          </Show>
          <Show when={displayName()}>
            <span class="pv-toolbar-name" title={resolvedPath()}>
              {displayName()}
            </span>
          </Show>
          <Show when={dims()}>
            <span class="pv-toolbar-meta">{dims()}</span>
          </Show>
        </div>

        <div class="pv-toolbar-right">
          <Show when={canOpenLightbox()}>
            <IconButton
              size="sm"
              variant="ghost"
              label={labels().openLightbox}
              onClick={handleOpenLightbox}
            >
              <Maximize2 size={ICON_SIZE.sm} aria-hidden="true" />
            </IconButton>
          </Show>
          {renderExternalButton("ghost")}
        </div>
      </div>

      <Switch
        fallback={
          <div class="pv-center-stage">
            <EmptyState
              icon={<FileText size={ICON_SIZE.lg} aria-hidden="true" />}
              title={labels().unsupportedTitle}
              description={labels().unsupportedDesc}
              actions={renderExternalButton("secondary")}
            />
          </div>
        }
      >
        <Match when={loadFailed()}>
          <div class="pv-center-stage">
            <EmptyState
              icon={<AlertCircle size={ICON_SIZE.lg} aria-hidden="true" />}
              title={labels().loadErrorTitle}
              description={labels().loadErrorDesc}
              actions={renderExternalButton("secondary")}
            />
          </div>
        </Match>

        <Match when={mediaKind() !== "unknown" && !resolvedUrl()}>
          <div class="pv-center-stage">
            <EmptyState
              icon={
                <Switch fallback={<ImageIcon size={ICON_SIZE.lg} aria-hidden="true" />}>
                  <Match when={mediaKind() === "audio"}>
                    <Music size={ICON_SIZE.lg} aria-hidden="true" />
                  </Match>
                  <Match when={mediaKind() === "video"}>
                    <Film size={ICON_SIZE.lg} aria-hidden="true" />
                  </Match>
                  <Match when={mediaKind() === "pdf"}>
                    <FileText size={ICON_SIZE.lg} aria-hidden="true" />
                  </Match>
                </Switch>
              }
              title={labels().emptySourceTitle}
              description={labels().emptySourceDesc}
              actions={renderExternalButton("secondary")}
            />
          </div>
        </Match>

        <Match when={mediaKind() === "image" && resolvedUrl()}>
          {(url) => (
            <div class="pv-media-image-stage">
              <button
                type="button"
                class="pv-media-image-trigger"
                classList={{ "is-static": !canOpenLightbox() }}
                aria-label={canOpenLightbox() ? labels().openLightbox : displayName() || labels().imageBadge}
                onClick={handleOpenLightbox}
              >
                <img
                  class="pv-media-img"
                  src={url()}
                  alt={displayName() || labels().imageBadge}
                  onLoad={(e) => {
                    const img = e.currentTarget;
                    if (img.naturalWidth > 0 && img.naturalHeight > 0) {
                      setDims(`${img.naturalWidth} × ${img.naturalHeight}`);
                    }
                  }}
                  onError={() => setLoadFailed(true)}
                />
                <Show when={canOpenLightbox()}>
                  <span class="pv-media-zoom-hint" aria-hidden="true">
                    <Maximize2 size={ICON_SIZE.xs} />
                    <span>{labels().zoomHint}</span>
                  </span>
                </Show>
              </button>
            </div>
          )}
        </Match>

        <Match when={mediaKind() === "audio" && resolvedUrl()}>
          {(url) => (
            <div class="pv-center-stage">
              <Card variant="elevated" class="pv-media-audio-card">
                <div class="pv-media-audio-header">
                  <div class="pv-media-audio-icon" aria-hidden="true">
                    <Music size={ICON_SIZE.lg} />
                  </div>
                  <div class="pv-media-audio-info">
                    <div class="pv-media-audio-title" title={resolvedPath()}>
                      {displayName() || labels().audioBadge}
                    </div>
                    <div class="pv-media-audio-sub">{resolvedMime()}</div>
                  </div>
                </div>
                <audio
                  class="pv-media-audio-el"
                  controls
                  preload="metadata"
                  src={url()}
                  onError={() => setLoadFailed(true)}
                />
              </Card>
            </div>
          )}
        </Match>

        <Match when={mediaKind() === "video" && resolvedUrl()}>
          {(url) => (
            <div class="pv-center-stage">
              <video
                class="pv-media-video-el"
                controls
                playsinline
                preload="metadata"
                src={url()}
                onLoadedMetadata={(e) => {
                  const v = e.currentTarget;
                  if (v.videoWidth > 0 && v.videoHeight > 0) {
                    setDims(`${v.videoWidth} × ${v.videoHeight}`);
                  }
                }}
                onError={() => setLoadFailed(true)}
              />
            </div>
          )}
        </Match>

        <Match when={mediaKind() === "pdf" && resolvedUrl()}>
          {(url) => (
            <div class="pv-media-pdf-stage">
              <iframe
                class="pv-media-pdf-frame"
                title={displayName() ? `${labels().pdfFrameTitle} - ${displayName()}` : labels().pdfFrameTitle}
                src={url()}
                onError={() => setLoadFailed(true)}
              />
            </div>
          )}
        </Match>
      </Switch>
    </div>
  );
}
