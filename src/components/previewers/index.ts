import { createComponent, type Component } from "solid-js";
import {
  createPreviewRegistry,
  matchByExtensions,
  type PreviewFileDescriptor,
  type PreviewRegistry,
  type Previewer,
  type PreviewerProps,
} from "../../lib/previewRegistry";
import {
  DEFAULT_HTML_PREVIEW_LABELS,
  HtmlPreview,
  type HtmlPreviewFileLike,
  type HtmlPreviewLabels,
  type HtmlPreviewProps,
} from "./HtmlPreview";
import {
  DEFAULT_MARKDOWN_FILE_PREVIEW_LABELS,
  MarkdownFilePreview,
  type MarkdownFilePreviewFileLike,
  type MarkdownFilePreviewLabels,
  type MarkdownFilePreviewProps,
} from "./MarkdownFilePreview";
import {
  DEFAULT_MEDIA_PREVIEW_LABELS,
  MediaPreview,
  detectMediaKind,
  type MediaKind,
  type MediaPreviewFileLike,
  type MediaPreviewLabels,
  type MediaPreviewProps,
} from "./MediaPreview";
import {
  DEFAULT_NOTEBOOK_PREVIEW_LABELS,
  NotebookPreview,
  type NotebookPreviewFileLike,
  type NotebookPreviewLabels,
  type NotebookPreviewProps,
} from "./NotebookPreview";
import {
  TablePreview,
  type TablePreviewLabels,
  type TablePreviewProps,
} from "./TablePreview";

export {
  TablePreview,
  HtmlPreview,
  MediaPreview,
  NotebookPreview,
  MarkdownFilePreview,
  detectMediaKind,
  DEFAULT_HTML_PREVIEW_LABELS,
  DEFAULT_MEDIA_PREVIEW_LABELS,
  DEFAULT_NOTEBOOK_PREVIEW_LABELS,
  DEFAULT_MARKDOWN_FILE_PREVIEW_LABELS,
};

export type {
  TablePreviewProps,
  TablePreviewLabels,
  HtmlPreviewProps,
  HtmlPreviewLabels,
  HtmlPreviewFileLike,
  MediaPreviewProps,
  MediaPreviewLabels,
  MediaPreviewFileLike,
  MediaKind,
  NotebookPreviewProps,
  NotebookPreviewLabels,
  NotebookPreviewFileLike,
  MarkdownFilePreviewProps,
  MarkdownFilePreviewLabels,
  MarkdownFilePreviewFileLike,
};

/** 文本预览上限：对齐后端 `read_project_file` 2 MiB 硬限制。 */
export const TEXT_PREVIEW_MAX_BYTES = 2 * 1024 * 1024;

/** 二进制媒体预览上限：对齐后端 `read_project_file_binary` 20 MB 硬限制。 */
export const BINARY_PREVIEW_MAX_BYTES = 20 * 1024 * 1024;

export const TABLE_EXTENSIONS = ["csv", "tsv"] as const;
export const MARKDOWN_EXTENSIONS = ["md", "mdx", "markdown"] as const;
export const HTML_EXTENSIONS = ["html", "htm"] as const;
export const NOTEBOOK_EXTENSIONS = ["ipynb"] as const;
export const SVG_EXTENSIONS = ["svg"] as const;
export const BINARY_MEDIA_EXTENSIONS = [
  "png",
  "jpg",
  "jpeg",
  "gif",
  "webp",
  "bmp",
  "ico",
  "avif",
  "mp3",
  "wav",
  "ogg",
  "flac",
  "m4a",
  "aac",
  "mp4",
  "webm",
  "mov",
  "ogv",
  "pdf",
] as const;

function toFileLike(file: PreviewFileDescriptor): {
  path: string;
  name?: string;
  mimeType?: string;
} {
  return {
    path: file.path,
    name: file.name,
    mimeType: file.mimeType ?? undefined,
  };
}

const TablePreviewAdapter: Component<PreviewerProps> = (props) =>
  createComponent(TablePreview, {
    get file() {
      return props.file;
    },
    get content() {
      return props.content;
    },
    get onRefresh() {
      return props.onRefresh;
    },
  });

const MarkdownFilePreviewAdapter: Component<PreviewerProps> = (props) =>
  createComponent(MarkdownFilePreview, {
    get file() {
      return toFileLike(props.file);
    },
    get content() {
      return props.content;
    },
    get project() {
      return props.project;
    },
    get onOpenFile() {
      return props.onOpenFile;
    },
    get onOpenLightbox() {
      return props.onOpenLightbox;
    },
    get mermaidLabels() {
      return props.mermaidLabels;
    },
  });

const HtmlPreviewAdapter: Component<PreviewerProps> = (props) =>
  createComponent(HtmlPreview, {
    get file() {
      return toFileLike(props.file);
    },
    get content() {
      return props.content;
    },
    get onOpenExternal() {
      return props.onOpenExternal;
    },
  });

const NotebookPreviewAdapter: Component<PreviewerProps> = (props) =>
  createComponent(NotebookPreview, {
    get file() {
      return toFileLike(props.file);
    },
    get content() {
      return props.content;
    },
    get project() {
      return props.project;
    },
    get onOpenExternal() {
      return props.onOpenExternal;
    },
    get onOpenLightbox() {
      return props.onOpenLightbox;
    },
    get onOpenFile() {
      return props.onOpenFile;
    },
    get mermaidLabels() {
      return props.mermaidLabels;
    },
  });

const MediaPreviewAdapter: Component<PreviewerProps> = (props) =>
  createComponent(MediaPreview, {
    get file() {
      return toFileLike(props.file);
    },
    get content() {
      return props.content;
    },
    get binaryUrl() {
      return props.binaryUrl;
    },
    get binaryData() {
      return props.binaryData;
    },
    get mimeType() {
      return props.file.mimeType;
    },
    get onOpenExternal() {
      return props.onOpenExternal;
    },
    get onOpenLightbox() {
      return props.onOpenLightbox;
    },
  });

const DEFAULT_PREVIEWERS: readonly Previewer[] = [
  {
    id: "table",
    label: "表格",
    match: matchByExtensions(TABLE_EXTENSIONS, 100),
    maxBytes: TEXT_PREVIEW_MAX_BYTES,
    defaultMode: "preview",
    binary: false,
    Component: TablePreviewAdapter,
  },
  {
    id: "markdown",
    label: "Markdown",
    match: matchByExtensions(MARKDOWN_EXTENSIONS, 100),
    maxBytes: TEXT_PREVIEW_MAX_BYTES,
    defaultMode: "preview",
    binary: false,
    supportsSplit: true,
    Component: MarkdownFilePreviewAdapter,
  },
  {
    id: "html",
    label: "HTML",
    match: matchByExtensions(HTML_EXTENSIONS, 100),
    maxBytes: TEXT_PREVIEW_MAX_BYTES,
    defaultMode: "preview",
    binary: false,
    Component: HtmlPreviewAdapter,
  },
  {
    id: "notebook",
    label: "Notebook",
    match: matchByExtensions(NOTEBOOK_EXTENSIONS, 100),
    maxBytes: TEXT_PREVIEW_MAX_BYTES,
    defaultMode: "preview",
    binary: false,
    Component: NotebookPreviewAdapter,
  },
  {
    id: "svg",
    label: "SVG",
    match: matchByExtensions(SVG_EXTENSIONS, 100),
    maxBytes: TEXT_PREVIEW_MAX_BYTES,
    defaultMode: "preview",
    binary: false,
    Component: MediaPreviewAdapter,
  },
  {
    id: "media",
    label: "媒体",
    match: matchByExtensions(BINARY_MEDIA_EXTENSIONS, 90),
    maxBytes: BINARY_PREVIEW_MAX_BYTES,
    defaultMode: "preview",
    binary: true,
    Component: MediaPreviewAdapter,
  },
];

/** 创建内置默认文件预览器注册表实例（CSV/TSV、Markdown、HTML、Notebook、SVG、图片/音视频/PDF）。 */
export function createDefaultPreviewRegistry(): PreviewRegistry {
  return createPreviewRegistry(DEFAULT_PREVIEWERS);
}

/** 工作台共享的默认文件预览器注册表单例。 */
export const defaultPreviewRegistry: PreviewRegistry = createDefaultPreviewRegistry();
