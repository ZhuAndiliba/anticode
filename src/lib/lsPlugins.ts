export type CustomItem = {
  name: string;
  kind: string;
  path: string;
  description: string;
  enabled: boolean;
  pluginId?: string;
  isBuiltin?: boolean;
  isSymlink?: boolean;
  isManaged?: boolean;
  forceDisabled?: boolean;
  disabledReason?: string;
  version?: string;
  installedFromId?: string;
  installedFromMarketplace?: string;
  installedFromVersion?: string;
};

export type LsPluginActionResult = {
  pluginId: string;
  usedLsRpc: boolean;
  refreshedMcp: boolean;
  removedSymlink: boolean;
};

export type LsPluginGuardResult = {
  allowed: boolean;
  reason?: string;
};

export type LsPluginConfirmOptions = {
  title: string;
  message: string;
  confirmLabel: string;
  cancelLabel: string;
  tone: "danger";
};

const DEFAULT_FORCE_DISABLED_REASON = "该插件已被策略强制禁用，无法切换状态。";
const INVALID_PLUGIN_ID_TOGGLE_REASON = "缺少有效的插件标识或标识包含非法字符，无法切换状态。";
const BUILTIN_UNINSTALL_REASON = "LS 内置插件不可卸载，仅支持停用。";
const MANAGED_UNINSTALL_REASON = "AntiCode 宿主托管插件不可手动卸载。";
const INVALID_PLUGIN_ID_UNINSTALL_REASON = "缺少有效的插件标识，无法卸载。";
const OUTSIDE_USER_DIR_UNINSTALL_REASON = "插件路径不在用户插件目录内，无法卸载。";

const MAX_PLUGIN_ID_CHARS = 128;
const CONTROL_CHAR_RE = /\p{Cc}/u;
const FORBIDDEN_ID_CHAR_RE = /[\\/\p{Cc}]/u;

function splitPathSegments(rawPath: string): string[] {
  const trimmed = rawPath.trim().replace(/[\\/]+$/, "");
  if (!trimmed) return [];
  return trimmed.split(/[\\/]+/).filter(Boolean);
}

/**
 * Resolve the stable directory/config identifier for an LS plugin.
 * Priority: `item.pluginId` -> last segment of `item.path` (keeps original directory name,
 * including any `.disabled` suffix) -> `item.name`.
 */
export function resolveLsPluginId(
  item: Pick<CustomItem, "pluginId" | "path" | "name">,
): string {
  const explicitRaw = item.pluginId ?? "";
  if (explicitRaw.trim().length > 0) {
    return CONTROL_CHAR_RE.test(explicitRaw) ? explicitRaw : explicitRaw.trim();
  }

  const segments = splitPathSegments(item.path ?? "");
  if (segments.length > 0) {
    const lastRaw = segments[segments.length - 1];
    const last = CONTROL_CHAR_RE.test(lastRaw) ? lastRaw : lastRaw.trim();
    if (last && last !== "." && last !== ".." && !/^[a-zA-Z]:$/.test(last)) {
      return last;
    }
  }

  const nameRaw = item.name ?? "";
  if (nameRaw.trim().length > 0) {
    return CONTROL_CHAR_RE.test(nameRaw) ? nameRaw : nameRaw.trim();
  }
  return "";
}

/**
 * Validate whether an LS plugin ID is safe for filesystem & config operations.
 * Mirrors backend `validate_ls_plugin_id`: non-empty, <= 128 Unicode chars,
 * not `.`/`..`, not starting with `.`, no `..`, and no path separators or control chars.
 */
export function isSafeLsPluginId(id: string): boolean {
  if (!id || !id.trim()) return false;
  if (FORBIDDEN_ID_CHAR_RE.test(id)) return false;
  const trimmed = id.trim();
  if (Array.from(trimmed).length > MAX_PLUGIN_ID_CHARS) return false;
  if (trimmed === "." || trimmed === "..") return false;
  if (trimmed.startsWith(".")) return false;
  if (trimmed.includes("..")) return false;
  return true;
}

/**
 * Check whether a path points inside a built-in plugins directory (e.g. `/builtin/plugins/...`).
 */
export function isBuiltinLsPluginPath(rawPath: string): boolean {
  const normalized = rawPath.trim().replace(/\\/g, "/").toLowerCase();
  if (!normalized) return false;
  return (
    normalized.includes("/builtin/plugins/") ||
    normalized.endsWith("/builtin/plugins") ||
    normalized.startsWith("builtin/plugins/") ||
    normalized === "builtin/plugins"
  );
}

/**
 * Check whether a plugin path lives under an allowed user `.gemini` plugins directory:
 * `~/.gemini/config/plugins/<id>` or `~/.gemini/<dataDir>/plugins/<id>` (excluding `builtin`).
 * When `expectedPluginId` is provided, the final directory segment must match it exactly.
 */
export function isUserLsPluginPath(
  rawPath: string,
  expectedPluginId?: string,
): boolean {
  if (!rawPath || CONTROL_CHAR_RE.test(rawPath)) return false;
  const trimmed = rawPath.trim();
  if (!trimmed || isBuiltinLsPluginPath(trimmed)) return false;

  const segments = splitPathSegments(trimmed);
  if (segments.length === 0) return false;
  if (segments.some((seg) => seg === "." || seg === "..")) return false;

  const lower = segments.map((seg) => seg.toLowerCase());
  const geminiIdx = lower.lastIndexOf(".gemini");
  if (geminiIdx === -1) return false;

  // Strictly `.gemini/<subdir>/plugins/<entry>` (matches backend config/plugins & <data_dir>/plugins).
  const subdir = segments[geminiIdx + 1];
  const pluginsSeg = lower[geminiIdx + 2];
  const pluginEntry = segments[geminiIdx + 3];
  if (
    !subdir ||
    subdir.startsWith(".") ||
    subdir.includes("..") ||
    subdir.toLowerCase() === "builtin" ||
    pluginsSeg !== "plugins" ||
    !pluginEntry ||
    geminiIdx + 3 !== segments.length - 1
  ) {
    return false;
  }

  if (!isSafeLsPluginId(pluginEntry)) return false;
  if (expectedPluginId !== undefined && pluginEntry !== expectedPluginId) {
    return false;
  }
  return true;
}

export function canToggleLsPlugin(item: CustomItem): LsPluginGuardResult {
  if (item.forceDisabled) {
    return {
      allowed: false,
      reason: item.disabledReason?.trim() || DEFAULT_FORCE_DISABLED_REASON,
    };
  }
  const id = resolveLsPluginId(item);
  if (!isSafeLsPluginId(id)) {
    return {
      allowed: false,
      reason: INVALID_PLUGIN_ID_TOGGLE_REASON,
    };
  }
  return { allowed: true };
}

export function canUninstallLsPlugin(item: CustomItem): LsPluginGuardResult {
  if (item.isBuiltin || isBuiltinLsPluginPath(item.path ?? "")) {
    return {
      allowed: false,
      reason: BUILTIN_UNINSTALL_REASON,
    };
  }
  if (item.isManaged) {
    return {
      allowed: false,
      reason: MANAGED_UNINSTALL_REASON,
    };
  }
  const id = resolveLsPluginId(item);
  if (!isSafeLsPluginId(id)) {
    return {
      allowed: false,
      reason: INVALID_PLUGIN_ID_UNINSTALL_REASON,
    };
  }
  if (!isUserLsPluginPath(item.path ?? "", id)) {
    return {
      allowed: false,
      reason: OUTSIDE_USER_DIR_UNINSTALL_REASON,
    };
  }
  return { allowed: true };
}

export function formatLsPluginVersion(version?: string | null): string {
  const trimmed = version?.trim() ?? "";
  if (!trimmed) return "";
  return `v${trimmed.replace(/^v/i, "")}`;
}

export function matchesLsPluginSearch(item: CustomItem, query: string): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  return (
    item.name.toLowerCase().includes(q) ||
    (item.pluginId ?? "").toLowerCase().includes(q) ||
    item.description.toLowerCase().includes(q) ||
    item.path.toLowerCase().includes(q)
  );
}

export function applyLsPluginToggle(
  plugins: readonly CustomItem[],
  pluginId: string,
  nextEnabled: boolean,
): CustomItem[] {
  return plugins.map((item) =>
    resolveLsPluginId(item) === pluginId ? { ...item, enabled: nextEnabled } : item,
  );
}

export function applyLsPluginUninstall(
  plugins: readonly CustomItem[],
  pluginId: string,
): CustomItem[] {
  return plugins.filter((item) => resolveLsPluginId(item) !== pluginId);
}

export function formatLsPluginToggleNotice(
  item: Pick<CustomItem, "name" | "pluginId" | "path">,
  nextEnabled: boolean,
  result: LsPluginActionResult,
): string {
  const action = nextEnabled ? "启用" : "停用";
  const label = item.name?.trim() || resolveLsPluginId(item) || result.pluginId;

  if (result.usedLsRpc && result.refreshedMcp) {
    return `已${action} LS 插件「${label}」（已同步到当前语言服务器并刷新 MCP 配置）。`;
  }
  if (result.usedLsRpc) {
    return `已${action} LS 插件「${label}」（已写入 config.json 并通知语言服务器）。`;
  }
  if (result.refreshedMcp) {
    return `已${action} LS 插件「${label}」（已写入 config.json 并刷新 MCP 配置）。`;
  }
  return `已${action} LS 插件「${label}」（已写入 config.json，重连或重启 LS 后生效）。`;
}

export function formatLsPluginUninstallNotice(
  item: Pick<CustomItem, "name" | "pluginId" | "path">,
  result: LsPluginActionResult,
): string {
  const label = item.name?.trim() || resolveLsPluginId(item) || result.pluginId;

  if (result.removedSymlink) {
    if (result.refreshedMcp) {
      return `已解除 LS 插件「${label}」的软链接（仅移除软链接，源目录未删除，并已刷新 MCP 配置）。`;
    }
    if (result.usedLsRpc) {
      return `已解除 LS 插件「${label}」的软链接（仅移除软链接，源目录未删除，已同步到语言服务器）。`;
    }
    return `已解除 LS 插件「${label}」的软链接（仅移除软链接，源目录未删除，已清理 config.json 配置项）。`;
  }

  if (result.usedLsRpc && result.refreshedMcp) {
    return `已通过语言服务器卸载 LS 插件「${label}」并刷新 MCP 配置。`;
  }
  if (result.usedLsRpc) {
    return `已通过语言服务器卸载 LS 插件「${label}」。`;
  }
  if (result.refreshedMcp) {
    return `已卸载 LS 插件「${label}」（已删除插件目录、清理 config.json 并刷新 MCP 配置）。`;
  }
  return `已卸载 LS 插件「${label}」（已删除插件目录并清理 config.json，重连或重启 LS 后生效）。`;
}

export function buildLsPluginUninstallConfirm(
  item: CustomItem,
): LsPluginConfirmOptions {
  const pluginId = resolveLsPluginId(item);
  const label = item.name?.trim() || pluginId;
  const pathLine = item.path?.trim() ? `\n路径：${item.path.trim()}` : "";

  if (item.isSymlink) {
    return {
      title: `解除软链接插件「${label}」`,
      message: `确认移除插件「${label}」（目录 ID：${pluginId}）？${pathLine}\n仅移除软链接，不会删除源目录，并同步清理 config.json 中的配置项。`,
      confirmLabel: "确认解除链接",
      cancelLabel: "取消",
      tone: "danger",
    };
  }

  return {
    title: `卸载 LS 插件「${label}」`,
    message: `确认卸载插件「${label}」（目录 ID：${pluginId}）？${pathLine}\n将永久删除插件目录并清理 config.json 中的配置项，此操作不可撤销。`,
    confirmLabel: "确认卸载",
    cancelLabel: "取消",
    tone: "danger",
  };
}
