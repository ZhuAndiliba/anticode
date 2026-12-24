import type { Component } from "solid-js";
import type { LightboxItem } from "../components/LightboxModal";
import type { MermaidBlockLabels } from "../components/MermaidBlock";

export type PreviewMode = "preview" | "code";

export type PreviewMatchFallbackReason = "exceeds-max-bytes";

export interface PreviewFileDescriptor {
  path: string;
  name?: string;
  sizeBytes?: number | null;
  mimeType?: string | null;
  isBinary?: boolean;
}

export interface NormalizedPreviewFile extends PreviewFileDescriptor {
  name: string;
  ext: string;
}

export interface PreviewerProps {
  file: PreviewFileDescriptor;
  content?: string | null;
  binaryUrl?: string | null;
  binaryData?: Uint8Array | null;
  project?: string | null;
  host?: string | null;
  onOpenExternal?: () => void;
  onOpenLightbox?: (item: LightboxItem) => void;
  onOpenFile?: (path: string, line?: number, endLine?: number) => void;
  mermaidLabels?: MermaidBlockLabels;
  onRefresh?: () => void;
}

export interface Previewer {
  id: string;
  label: string;
  /** 匹配分值：<= 0 表示不匹配，分高者胜出；同分按注册顺序稳定决胜。 */
  match: (file: PreviewFileDescriptor) => number;
  /** 最大可预览字节数；超出时降级到次优预览器或源码模式。 */
  maxBytes?: number;
  defaultMode: PreviewMode;
  /** 为 true 时禁止切回源码编辑（如图片 / PDF / 音视频）。 */
  binary?: boolean;
  /** 为 true 时保留既有源码 / 分屏 / 预览三态（如 Markdown）。 */
  supportsSplit?: boolean;
  Component: Component<PreviewerProps>;
}

export interface PreviewMatchCandidate {
  previewer: Previewer;
  score: number;
  order: number;
}

export interface PreviewMatchRejected {
  previewer: Previewer;
  score: number;
  order: number;
  reason: PreviewMatchFallbackReason;
  maxBytes: number;
  sizeBytes: number;
}

export interface PreviewMatchResult {
  previewer: Previewer | null;
  score: number;
  candidates: readonly PreviewMatchCandidate[];
  rejected: readonly PreviewMatchRejected[];
  fallbackReason?: PreviewMatchFallbackReason;
  exceededPreviewer?: Previewer;
}

export interface PreviewRegistry {
  register: (previewer: Previewer) => () => void;
  unregister: (id: string) => boolean;
  get: (id: string) => Previewer | undefined;
  list: () => readonly Previewer[];
  match: (file: PreviewFileDescriptor) => PreviewMatchResult;
}

/** 从路径中提取文件名（兼容 POSIX 与 Windows 分隔符）。 */
export function extractFileName(filePath: string): string {
  const trimmed = filePath.replace(/[\\/]+$/, "");
  if (!trimmed) return "";
  const slash = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
  return slash >= 0 ? trimmed.slice(slash + 1) : trimmed;
}

/** 提取小写无点扩展名；无扩展名或仅前导点（如 `.gitignore`）返回空串。 */
export function extractFileExt(filePathOrName: string): string {
  const name = extractFileName(filePathOrName);
  const dot = name.lastIndexOf(".");
  if (dot <= 0 || dot === name.length - 1) return "";
  return name.slice(dot + 1).toLowerCase();
}

export function normalizePreviewFile(file: PreviewFileDescriptor): NormalizedPreviewFile {
  const name = file.name && file.name.trim() !== "" ? file.name : extractFileName(file.path);
  const ext = extractFileExt(name || file.path);
  return {
    ...file,
    name,
    ext,
  };
}

/** 按扩展名集合构造固定分值的匹配函数（自动忽略大小写与前导点）。 */
export function matchByExtensions(
  extensions: readonly string[],
  score = 10,
): (file: PreviewFileDescriptor) => number {
  const normalized = new Set<string>();
  for (const raw of extensions) {
    const clean = raw.trim().replace(/^\.+/, "").toLowerCase();
    if (clean) normalized.add(clean);
  }
  return (file: PreviewFileDescriptor) => {
    const ext = extractFileExt(file.name && file.name.trim() !== "" ? file.name : file.path);
    return ext && normalized.has(ext) ? score : 0;
  };
}

/** 在给定注册表或预览器列表中按打分、注册顺序与 maxBytes 约束匹配最佳预览器。 */
export function matchPreviewer(
  source: PreviewRegistry | readonly Previewer[],
  file: PreviewFileDescriptor,
): PreviewMatchResult {
  const list = Array.isArray(source) ? source : (source as PreviewRegistry).list();
  const normalized = normalizePreviewFile(file);
  const sizeBytes =
    typeof normalized.sizeBytes === "number" && Number.isFinite(normalized.sizeBytes)
      ? normalized.sizeBytes
      : null;

  const scored: Array<{ previewer: Previewer; score: number; order: number }> = [];
  for (let order = 0; order < list.length; order += 1) {
    const previewer = list[order];
    const score = previewer.match(normalized);
    if (typeof score === "number" && Number.isFinite(score) && score > 0) {
      scored.push({ previewer, score, order });
    }
  }

  // 分高者胜出，平分按注册顺序稳定决胜。
  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return a.order - b.order;
  });

  const candidates: PreviewMatchCandidate[] = [];
  const rejected: PreviewMatchRejected[] = [];

  for (const item of scored) {
    const maxBytes = item.previewer.maxBytes;
    if (
      sizeBytes != null &&
      typeof maxBytes === "number" &&
      Number.isFinite(maxBytes) &&
      maxBytes >= 0 &&
      sizeBytes > maxBytes
    ) {
      rejected.push({
        previewer: item.previewer,
        score: item.score,
        order: item.order,
        reason: "exceeds-max-bytes",
        maxBytes,
        sizeBytes,
      });
    } else {
      candidates.push(item);
    }
  }

  const winner = candidates[0] ?? null;
  const topScored = scored[0] ?? null;
  const topRejected =
    topScored && rejected.length > 0 && rejected[0].order === topScored.order
      ? rejected[0]
      : null;

  const result: PreviewMatchResult = {
    previewer: winner ? winner.previewer : null,
    score: winner ? winner.score : 0,
    candidates,
    rejected,
  };

  if (topRejected) {
    result.fallbackReason = "exceeds-max-bytes";
    result.exceededPreviewer = topRejected.previewer;
  }

  return result;
}

/** 创建可插拔的打分式文件预览器注册表。 */
export function createPreviewRegistry(initial: readonly Previewer[] = []): PreviewRegistry {
  const entries: Previewer[] = [];

  const register = (previewer: Previewer): (() => void) => {
    const existingIndex = entries.findIndex((item) => item.id === previewer.id);
    if (existingIndex >= 0) {
      entries[existingIndex] = previewer;
    } else {
      entries.push(previewer);
    }
    return () => {
      const idx = entries.indexOf(previewer);
      if (idx >= 0) entries.splice(idx, 1);
    };
  };

  const unregister = (id: string): boolean => {
    const idx = entries.findIndex((item) => item.id === id);
    if (idx < 0) return false;
    entries.splice(idx, 1);
    return true;
  };

  const get = (id: string): Previewer | undefined =>
    entries.find((item) => item.id === id);

  const list = (): readonly Previewer[] => entries.slice();

  const match = (file: PreviewFileDescriptor): PreviewMatchResult =>
    matchPreviewer(entries, file);

  for (const previewer of initial) {
    register(previewer);
  }

  return {
    register,
    unregister,
    get,
    list,
    match,
  };
}
