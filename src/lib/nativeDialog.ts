import { homeDir } from "@tauri-apps/api/path";
import { open, type DialogFilter, type OpenDialogOptions } from "@tauri-apps/plugin-dialog";

export type NativeDialogFilter = {
  name: string;
  extensions: string[];
};

export type PickLocalDirectoryOptions = {
  title?: string;
  defaultPath?: string;
};

export type PickLocalFileOptions = {
  title?: string;
  defaultPath?: string;
  filters?: NativeDialogFilter[];
};

export type NativeDialogDeps = {
  isAvailable?: () => boolean;
  openDialog?: (options?: OpenDialogOptions) => Promise<string | string[] | null>;
  getHomeDir?: () => Promise<string>;
};

export function isNativeDialogAvailable(runtime: unknown = globalThis): boolean {
  if (!runtime || typeof runtime !== "object") return false;
  const target = runtime as {
    isTauri?: unknown;
    __TAURI_INTERNALS__?: unknown;
    __TAURI__?: unknown;
  };
  return Boolean(target.isTauri || target.__TAURI_INTERNALS__ || target.__TAURI__);
}

function normalizeExtensions(extensions: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of extensions) {
    const cleaned = raw.trim().replace(/^\*+/, "").replace(/^\.+/, "");
    if (!cleaned || seen.has(cleaned)) continue;
    seen.add(cleaned);
    out.push(cleaned);
  }
  return out;
}

export function normalizeDialogFilters(
  filters?: NativeDialogFilter[],
): DialogFilter[] | undefined {
  if (!Array.isArray(filters) || filters.length === 0) return undefined;
  const out: DialogFilter[] = [];
  for (const filter of filters) {
    const name = filter?.name?.trim() ?? "";
    const extensions = Array.isArray(filter?.extensions)
      ? normalizeExtensions(filter.extensions)
      : [];
    if (!name || extensions.length === 0) continue;
    out.push({ name, extensions });
  }
  return out.length > 0 ? out : undefined;
}

function isTildePath(rawPath: string): boolean {
  return rawPath === "~" || rawPath.startsWith("~/") || rawPath.startsWith("~\\");
}

export function expandTildePath(rawPath: string, home: string): string {
  if (!isTildePath(rawPath)) return rawPath;
  const trimmedHome = home.trim();
  if (!trimmedHome) return "";

  const isPosixRoot = /^\/+$/.test(trimmedHome);
  const isWindowsDriveRoot = /^[a-zA-Z]:[\\/]+$/.test(trimmedHome);
  const sep = trimmedHome.includes("\\") || /^[a-zA-Z]:/.test(trimmedHome) ? "\\" : "/";

  const baseHome = isPosixRoot
    ? "/"
    : isWindowsDriveRoot
      ? `${trimmedHome.slice(0, 2)}${sep}`
      : trimmedHome.replace(/[\\/]+$/, "");

  if (rawPath === "~") return baseHome;
  const rest = rawPath.slice(2).replace(/^[\\/]+/, "").replace(/[\\/]+/g, sep);
  if (!rest) return baseHome;
  if (isPosixRoot || isWindowsDriveRoot) {
    return `${baseHome}${rest}`;
  }
  return `${baseHome}${sep}${rest}`;
}

async function resolveDefaultPath(
  rawPath: string | undefined,
  getHomeDir: () => Promise<string>,
): Promise<string | undefined> {
  const trimmed = rawPath?.trim() ?? "";
  if (!trimmed) return undefined;
  if (isTildePath(trimmed)) {
    try {
      const home = await getHomeDir();
      const expanded = expandTildePath(trimmed, home);
      return expanded || undefined;
    } catch {
      return undefined;
    }
  }
  return trimmed;
}

function extractSinglePath(result: string | string[] | null | undefined): string | null {
  if (typeof result === "string") {
    return result.length > 0 ? result : null;
  }
  if (Array.isArray(result)) {
    for (const item of result) {
      if (typeof item === "string" && item.length > 0) {
        return item;
      }
    }
  }
  return null;
}

function extractMultiplePaths(result: string | string[] | null | undefined): string[] {
  if (typeof result === "string") {
    return result.length > 0 ? [result] : [];
  }
  if (Array.isArray(result)) {
    const out: string[] = [];
    for (const item of result) {
      if (typeof item === "string" && item.length > 0) {
        out.push(item);
      }
    }
    return out;
  }
  return [];
}

export function createNativeDialog(deps: NativeDialogDeps = {}) {
  const checkAvailable = deps.isAvailable ?? (() => isNativeDialogAvailable());
  const openDialog = deps.openDialog ?? open;
  const getHomeDir = deps.getHomeDir ?? homeDir;

  async function pickLocalDirectory(
    opts: PickLocalDirectoryOptions = {},
  ): Promise<string | null> {
    if (!checkAvailable()) return null;

    const options: OpenDialogOptions = {
      directory: true,
      multiple: false,
    };
    const title = opts.title?.trim();
    if (title) options.title = title;
    const defaultPath = await resolveDefaultPath(opts.defaultPath, getHomeDir);
    if (defaultPath) options.defaultPath = defaultPath;

    try {
      const selected = await openDialog(options);
      return extractSinglePath(selected);
    } catch {
      return null;
    }
  }

  async function pickLocalDirectories(
    opts: PickLocalDirectoryOptions = {},
  ): Promise<string[]> {
    if (!checkAvailable()) return [];

    const options: OpenDialogOptions = {
      directory: true,
      multiple: true,
    };
    const title = opts.title?.trim();
    if (title) options.title = title;
    const defaultPath = await resolveDefaultPath(opts.defaultPath, getHomeDir);
    if (defaultPath) options.defaultPath = defaultPath;

    try {
      const selected = await openDialog(options);
      return extractMultiplePaths(selected);
    } catch {
      return [];
    }
  }

  async function pickLocalFile(
    opts: PickLocalFileOptions = {},
  ): Promise<string | null> {
    if (!checkAvailable()) return null;

    const options: OpenDialogOptions = {
      directory: false,
      multiple: false,
    };
    const title = opts.title?.trim();
    if (title) options.title = title;
    const defaultPath = await resolveDefaultPath(opts.defaultPath, getHomeDir);
    if (defaultPath) options.defaultPath = defaultPath;
    const filters = normalizeDialogFilters(opts.filters);
    if (filters) options.filters = filters;

    try {
      const selected = await openDialog(options);
      return extractSinglePath(selected);
    } catch {
      return null;
    }
  }

  return {
    pickLocalDirectory,
    pickLocalDirectories,
    pickLocalFile,
  };
}

const defaultNativeDialog = createNativeDialog();

export function pickLocalDirectory(
  opts?: PickLocalDirectoryOptions,
): Promise<string | null> {
  return defaultNativeDialog.pickLocalDirectory(opts);
}

export function pickLocalDirectories(
  opts?: PickLocalDirectoryOptions,
): Promise<string[]> {
  return defaultNativeDialog.pickLocalDirectories(opts);
}

export function pickLocalFile(
  opts?: PickLocalFileOptions,
): Promise<string | null> {
  return defaultNativeDialog.pickLocalFile(opts);
}
