import { Channel, invoke } from "@tauri-apps/api/core";
import {
  AlertTriangle,
  ArrowLeft,
  Box,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Code2,
  Copy,
  Cpu,
  Download,
  ExternalLink,
  Eye,
  EyeOff,
  Flame,
  FolderInput,
  HardDrive,
  Keyboard,
  KeyRound,
  MessageSquare,
  Monitor,
  Palette,
  Pencil,
  Plug,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  Server,
  ShieldCheck,
  Sliders,
  Sparkles,
  Trash2,
  Unplug,
  Wrench,
  X,
} from "lucide-solid";
import { For, Show, createEffect, createMemo, createSignal, onMount } from "solid-js";
import { createStore } from "solid-js/store";
import { messages as t } from "../locales/zh-CN";
import {
  authMethodLabel,
  effectiveDataDirMode,
  formatBytes,
  hostEndpointSummary,
  hostKindLabel,
  type AppSettings,
  type DataDirMode,
  type Host,
  type HostSessionState,
  type InstalledLsVersion,
  type KnownHostRecord,
  type LsInstallProgress,
  type LsReleaseItem,
  type LsStatus,
  type OfficialConflict,
  type TargetKind,
} from "../types";
import { AppUpdater } from "./AppUpdater";
import type { ComposerModel } from "./ChatComposer";
import { askConfirm } from "./ConfirmDialog";
import { CustomSelect } from "./CustomSelect";
import { SettingsExtensionsTab } from "./SettingsExtensionsTab";
import { SettingsShortcutsDataTab } from "./SettingsShortcutsDataTab";
import { ThemeToggle } from "./ThemeToggle";
import "./SettingsView.css";

export type ExternalEditor = "auto" | "cursor" | "vscode" | "zed" | "windsurf";

export type ExtendedAppSettings = AppSettings;

type SettingsTab = "clients" | "ssh" | "workflow" | "extensions" | "shortcuts_data";
type ClientFilter = "all" | TargetKind;

type SettingsSearchItem = {
  id: string;
  tab: SettingsTab;
  title: string;
  keywords: string;
};

const SETTINGS_SEARCH_INDEX: readonly SettingsSearchItem[] = [
  { id: "clients", tab: "clients", title: "客户端与 LS 版本管理", keywords: "本机 wsl ssh language server ls 版本 安装 导入 目录" },
  { id: "ssh", tab: "ssh", title: "SSH 密钥与主机指纹", keywords: "ssh 公钥 私钥 known_hosts 指纹 认证" },
  { id: "workflow-chat", tab: "workflow", title: "对话与工作流偏好", keywords: "发送 enter ctrl 模型 推理 力度 建议 胶囊 审批 粘贴 折叠" },
  { id: "workflow-theme", tab: "workflow", title: "外观主题与插件插槽", keywords: "浅色 暗色 跟随系统 主题 theme 壁纸" },
  { id: "workflow-startup", tab: "workflow", title: "启动连接与数据目录", keywords: "自动连接 默认客户端 共享目录 独立隔离" },
  { id: "workflow-editor", tab: "workflow", title: "外部编辑器与系统托盘", keywords: "cursor vscode zed windsurf 托盘 关闭" },
  { id: "workflow-cache", tab: "workflow", title: "上下文与缓存保护", keywords: "cache keepalive 自动压缩 compact 配额 预警 卡顿" },
  { id: "workflow-hidden", tab: "workflow", title: "已隐藏项目与更新", keywords: "隐藏 项目 恢复 版本 更新" },
  { id: "ext-mcp", tab: "extensions", title: "MCP 服务器启停与探测", keywords: "mcp 服务器 连通 测试 mcp_config.json json" },
  { id: "ext-rules", tab: "extensions", title: "Rules / Skills / Workflows / GEMINI.md", keywords: "规则 rule skill workflow plugin gemini.md 扩展 自定义" },
  { id: "shortcuts", tab: "shortcuts_data", title: "全局快捷键对照与录制", keywords: "快捷键 shortcut keybinding ctrl+k ctrl+p btw" },
  { id: "data-export", tab: "shortcuts_data", title: "配置导出导入与缓存清理", keywords: "导出 导入 备份 日志 缓存 清理 storage" },
];

const SEND_SHORTCUT_OPTIONS = [
  { value: "enter", label: "Enter 发送（Shift+Enter 换行）", description: "默认聊天输入习惯" },
  { value: "ctrl_enter", label: "Ctrl+Enter 发送（Enter 换行）", description: "适合频繁多行输入代码与长提示词" },
] as const;

const DEFAULT_EFFORT_OPTIONS = [
  { value: "", label: "自动（沿用模型默认）" },
  { value: "low", label: "低（快速响应）" },
  { value: "medium", label: "中（均衡）" },
  { value: "high", label: "高（深度推理）" },
  { value: "xhigh", label: "极高（复杂任务）" },
] as const;

const APPROVAL_POLICY_OPTIONS = [
  { value: "ask", label: "逐次询问确认（推荐）", description: "所有写文件与命令审批均弹窗确认" },
  { value: "auto_safe", label: "仅高危命令询问", description: "标记为自动放行的常规操作自动通过" },
  { value: "auto_all", label: "全自动放行（谨慎）", description: "仅在受信任的隔离开发环境使用" },
] as const;

const PASTE_COLLAPSE_PRESETS = [
  { label: "关闭", value: 0 },
  { label: "600 字", value: 600 },
  { label: "1200 字", value: 1200 },
  { label: "2000 字", value: 2000 },
] as const;

const EXTERNAL_EDITOR_OPTIONS = [
  {
    value: "auto",
    label: "自动检测（推荐）",
    description: "按 Cursor / VS Code / Zed / Windsurf 顺序自动识别已安装编辑器",
  },
  { value: "cursor", label: "Cursor", description: "使用 cursor --goto 打开文件并定位行列" },
  { value: "vscode", label: "VS Code", description: "使用 code --goto 打开文件并定位行列" },
  { value: "zed", label: "Zed", description: "使用 zed 打开文件并定位行列" },
  { value: "windsurf", label: "Windsurf", description: "使用 windsurf --goto 打开文件并定位行列" },
] as const;

const AUTO_COMPACT_PRESETS = [
  { label: "关闭", value: 0 },
  { label: "80K", value: 80_000 },
  { label: "120K", value: 120_000 },
  { label: "160K", value: 160_000 },
] as const;

const STALL_HINT_PRESETS = [
  { label: "关闭", value: 0 },
  { label: "3 分钟", value: 3 },
  { label: "5 分钟", value: 5 },
  { label: "10 分钟", value: 10 },
] as const;

type TestState = {
  busy?: boolean;
  ok?: boolean;
  message?: string;
};

const hostKey = (alias: string) => JSON.stringify(alias);

const stageLabel = (stage: LsInstallProgress["stage"]): string => {
  switch (stage) {
    case "probing":
      return "正在探测目标环境";
    case "downloading":
      return "正在下载语言服务器";
    case "extracting":
      return "正在解压文件";
    case "verifying":
      return "正在校验 SHA-256";
    case "activating":
      return "正在设为启用版本";
    case "done":
      return "安装完成";
  }
};

const formatLsVersion = (version: string): string => {
  if (version === "custom") return "自定义路径";
  return /^\d/.test(version) ? `v${version}` : version;
};

const sourceLabel = (source: InstalledLsVersion["source"]): string => {
  switch (source) {
    case "managed":
      return "软件托管";
    case "imported":
      return "导入自官方";
    case "custom":
      return "自定义";
  }
};

export function HostKindIcon(props: { kind: TargetKind; size?: number }) {
  const size = () => props.size ?? 15;
  return (
    <Show
      when={props.kind === "local"}
      fallback={
        <Show when={props.kind === "wsl"} fallback={<Server size={size()} />}>
          <Box size={size()} />
        </Show>
      }
    >
      <Monitor size={size()} />
    </Show>
  );
}

export type SettingsViewProps = {
  hosts: Host[];
  settings: ExtendedAppSettings;
  sessions: Record<string, HostSessionState>;
  activeHost?: string;
  availableModels?: readonly ComposerModel[];
  initialLsHost?: string;
  onBack: () => void;
  onOpenWorkspace: (alias: string) => void;
  onConnect: (alias: string, options?: { isolated?: boolean }) => Promise<void>;
  onDisconnect: (alias: string) => Promise<void>;
  onStopConflict: (alias: string, conflict: OfficialConflict) => Promise<void>;
  onSetHostMode: (alias: string, mode: DataDirMode | "default", connectNow?: boolean) => Promise<void>;
  stoppingConflictHost?: string;
  onRefreshHosts: () => Promise<void>;
  onAddSshHost: () => void;
  onEditSshHost: (host: Host) => void;
  onDeletedHost: (alias: string) => Promise<void>;
  onSettingsSaved: (settings: ExtendedAppSettings) => void;
  runWithHostKeyRetry: <T>(action: () => Promise<T>) => Promise<T>;
  onUnhideProject?: (host: string, projectPath: string) => Promise<void> | void;
};

export function SettingsView(props: SettingsViewProps) {
  const [activeTab, setActiveTab] = createSignal<SettingsTab>("clients");
  const [settingsSearch, setSettingsSearch] = createSignal("");
  const [filter, setFilter] = createSignal<ClientFilter>("all");
  const [banner, setBanner] = createSignal<{ kind: "info" | "success" | "error"; text: string } | null>(null);

  const searchMatches = createMemo(() => {
    const q = settingsSearch().trim().toLowerCase();
    if (!q) return [];
    return SETTINGS_SEARCH_INDEX.filter(
      (item) =>
        item.title.toLowerCase().includes(q) || item.keywords.toLowerCase().includes(q),
    );
  });

  const defaultModelOptions = createMemo(() => {
    const base = [{ value: "", label: "自动（沿用语言服务默认）" }];
    const seen = new Set<string>();
    for (const m of props.availableModels ?? []) {
      if (!m.id || seen.has(m.id)) continue;
      seen.add(m.id);
      base.push({ value: m.id, label: m.label || m.id });
    }
    const saved = props.settings.defaultModel?.trim();
    if (saved && !seen.has(saved)) {
      base.push({ value: saved, label: `${saved}（已保存）` });
    }
    return base;
  });

  // Client scan & official releases fetch
  const [scanning, setScanning] = createSignal(false);
  const [fetchingReleases, setFetchingReleases] = createSignal(false);
  const [officialReleases, setOfficialReleases] = createSignal<LsReleaseItem[]>([]);

  // Per-host test results & deletion busy
  const [testStates, setTestStates] = createStore<Record<string, TestState>>({});
  const [deletingAlias, setDeletingAlias] = createSignal<string | null>(null);

  // LS management state
  const [lsHostAlias, setLsHostAlias] = createSignal<string>(props.initialLsHost ?? "");
  const [lsStatuses, setLsStatuses] = createStore<Record<string, LsStatus | undefined>>({});
  const [lsLoading, setLsLoading] = createStore<Record<string, boolean>>({});
  const [lsError, setLsError] = createStore<Record<string, string | undefined>>({});
  const [lsActionBusy, setLsActionBusy] = createStore<Record<string, string | undefined>>({});
  const [installProgress, setInstallProgress] = createStore<Record<string, LsInstallProgress | undefined>>({});
  const [customPathOpen, setCustomPathOpen] = createSignal(false);
  const [customPathDraft, setCustomPathDraft] = createSignal("");
  let lsPanelRef: HTMLDivElement | undefined;

  // SSH keys & known hosts state
  const [publicKey, setPublicKey] = createSignal("");
  const [keyLoading, setKeyLoading] = createSignal(false);
  const [keyCopied, setKeyCopied] = createSignal(false);
  const [regenerating, setRegenerating] = createSignal(false);
  const [knownHosts, setKnownHosts] = createSignal<KnownHostRecord[]>([]);
  const [knownLoading, setKnownLoading] = createSignal(false);
  const [removingEndpoint, setRemovingEndpoint] = createSignal<string | null>(null);
  const [sshTabError, setSshTabError] = createSignal("");

  // General settings state
  const [savingSettings, setSavingSettings] = createSignal(false);
  const [settingsSavedHint, setSettingsSavedHint] = createSignal("");
  const [settingsError, setSettingsError] = createSignal("");
  const [compactDraftK, setCompactDraftK] = createSignal("");
  const [stallDraftMin, setStallDraftMin] = createSignal("");

  createEffect(() => {
    const tokens = props.settings.autoCompactTokens ?? 0;
    setCompactDraftK(tokens > 0 ? String(Math.round(tokens / 1000)) : "0");
  });

  createEffect(() => {
    const mins = props.settings.stallHintMinutes ?? 5;
    setStallDraftMin(String(mins));
  });

  const hiddenProjectGroups = createMemo(() => {
    const map = props.settings.hiddenProjects ?? {};
    const hostLookup = new Map(props.hosts.map((h) => [h.alias, h]));
    return Object.entries(map)
      .filter(([, paths]) => Array.isArray(paths) && paths.length > 0)
      .map(([alias, paths]) => {
        const host = hostLookup.get(alias);
        return {
          alias,
          label: host?.label ?? alias,
          kind: host?.kind ?? ("ssh" as TargetKind),
          knownHost: Boolean(host),
          paths,
        };
      });
  });

  const totalHiddenProjects = createMemo(() =>
    hiddenProjectGroups().reduce((acc, g) => acc + g.paths.length, 0),
  );

  const hostCounts = createMemo(() => {
    const all = props.hosts.length;
    const local = props.hosts.filter((h) => h.kind === "local").length;
    const wsl = props.hosts.filter((h) => h.kind === "wsl").length;
    const ssh = props.hosts.filter((h) => h.kind === "ssh").length;
    return { all, local, wsl, ssh };
  });

  const filteredHosts = createMemo(() => {
    const f = filter();
    if (f === "all") return props.hosts;
    return props.hosts.filter((h) => h.kind === f);
  });

  const defaultTargetOptions = createMemo(() =>
    props.hosts.map((host) => ({
      value: host.alias,
      label: host.label,
      badge: hostKindLabel(host.kind),
    })),
  );

  const hostDataDirModeOptions = createMemo(() => [
    {
      value: "default",
      label: `跟随全局（当前：${props.settings.dataDirMode === "shared" ? "共享官方" : "独立隔离"}）`,
    },
    {
      value: "shared",
      label: "共享官方目录（antigravity）",
    },
    {
      value: "isolated",
      label: "独立隔离目录（antigravity-desktop）",
    },
  ]);

  const selectedLsHost = createMemo(() => props.hosts.find((h) => h.alias === lsHostAlias()));
  const selectedLsStatus = createMemo(() => {
    const alias = lsHostAlias();
    return alias ? lsStatuses[hostKey(alias)] : undefined;
  });

  const mergedReleases = createMemo(() => {
    const status = selectedLsStatus();
    const map = new Map<string, LsReleaseItem>();
    for (const item of status?.verifiedReleases ?? []) {
      map.set(item.version, item);
    }
    for (const item of officialReleases()) {
      if (!map.has(item.version)) {
        map.set(item.version, item);
      }
    }
    const list = Array.from(map.values());
    return {
      verified: list.filter((r) => r.verified),
      experimental: list.filter((r) => !r.verified),
    };
  });

  createEffect(() => {
    if (props.initialLsHost) {
      setActiveTab("clients");
      setLsHostAlias(props.initialLsHost);
      void loadLsStatus(props.initialLsHost);
    }
  });

  createEffect(() => {
    const status = selectedLsStatus();
    if (status) {
      setCustomPathDraft(status.customPath ?? "");
    }
  });

  createEffect(() => {
    const alias = lsHostAlias();
    if (alias && !props.hosts.some((h) => h.alias === alias)) {
      setLsHostAlias("");
    }
  });

  createEffect(() => {
    if (activeTab() === "ssh") {
      void loadSshSecurityData();
    }
  });

  onMount(() => {
    if (props.initialLsHost) {
      void loadLsStatus(props.initialLsHost);
    } else if (props.hosts.length > 0) {
      const preferred = props.hosts.find((h) => h.alias === props.settings.defaultTarget)?.alias ?? props.hosts[0].alias;
      setLsHostAlias(preferred);
      void loadLsStatus(preferred);
    }
  });

  function showNotice(kind: "info" | "success" | "error", text: string) {
    setBanner({ kind, text });
  }

  async function scanLocalTargets() {
    setScanning(true);
    setBanner(null);
    try {
      const found = await invoke<Host[]>("scan_local_targets");
      await props.onRefreshHosts();
      const wslCount = found.filter((h) => h.kind === "wsl").length;
      showNotice(
        "success",
        wslCount > 0
          ? `扫描完成：检测到本机与 ${wslCount} 个 WSL 发行版。`
          : "扫描完成：已同步本机目标（当前系统未检测到 WSL 发行版）。",
      );
    } catch (err) {
      showNotice("error", `扫描本机 / WSL 失败：${String(err)}`);
    } finally {
      setScanning(false);
    }
  }

  async function fetchOfficialReleases() {
    setFetchingReleases(true);
    setBanner(null);
    try {
      const releases = await invoke<LsReleaseItem[]>("ls_fetch_official_releases");
      setOfficialReleases(releases);
      const expCount = releases.filter((r) => !r.verified).length;
      showNotice(
        "success",
        expCount > 0
          ? `已拉取官方 LS 版本目录，共 ${releases.length} 个版本（含 ${expCount} 个官方新版）。`
          : `已同步官方 LS 版本目录，共 ${releases.length} 个已验证版本。`,
      );
    } catch (err) {
      showNotice("error", `检查官方 LS 版本失败：${String(err)}`);
    } finally {
      setFetchingReleases(false);
    }
  }

  async function testSshHost(host: Host) {
    const key = hostKey(host.alias);
    setTestStates(key, { busy: true, ok: undefined, message: "正在测试 SSH 连通性…" });
    try {
      const output = await props.runWithHostKeyRetry(() =>
        invoke<string>("test_ssh_host", { alias: host.alias }),
      );
      setTestStates(key, {
        busy: false,
        ok: true,
        message: output ? `连接成功：${output.trim()}` : "SSH 连接成功",
      });
    } catch (err) {
      setTestStates(key, {
        busy: false,
        ok: false,
        message: `测试失败：${String(err)}`,
      });
    }
  }

  async function deleteSshHost(host: Host) {
    const ok = await askConfirm({
      title: "删除 SSH 主机",
      message: `确定删除 SSH 主机「${host.label}」吗？该主机下的连接、终端和项目列表记录也将一并移除。`,
      confirmLabel: "删除主机",
      tone: "danger",
    });
    if (!ok) return;
    setDeletingAlias(host.alias);
    try {
      await invoke("delete_ssh_host", { alias: host.alias });
      if (lsHostAlias() === host.alias) setLsHostAlias("");
      await props.onDeletedHost(host.alias);
      showNotice("success", `已删除 SSH 主机「${host.label}」。`);
    } catch (err) {
      showNotice("error", `删除 SSH 主机失败：${String(err)}`);
    } finally {
      setDeletingAlias(null);
    }
  }

  async function openLsManager(alias: string) {
    setLsHostAlias(alias);
    setCustomPathOpen(false);
    await loadLsStatus(alias);
    requestAnimationFrame(() => {
      lsPanelRef?.scrollIntoView({ behavior: "smooth", block: "nearest" });
    });
  }

  async function loadLsStatus(alias: string) {
    const key = hostKey(alias);
    setLsLoading(key, true);
    setLsError(key, undefined);
    try {
      const status = await props.runWithHostKeyRetry(() =>
        invoke<LsStatus>("ls_status", { host: alias }),
      );
      setLsStatuses(key, status);
      if (lsHostAlias() === alias) {
        setCustomPathDraft(status.customPath ?? "");
      }
    } catch (err) {
      setLsError(key, String(err));
    } finally {
      setLsLoading(key, false);
    }
  }

  async function installLsRelease(alias: string, release: LsReleaseItem) {
    const key = hostKey(alias);
    setLsError(key, undefined);
    setLsActionBusy(key, `install:${release.version}`);
    setInstallProgress(key, {
      stage: "probing",
      version: release.version,
      downloadedBytes: 0,
      totalBytes: null,
      percent: null,
      message: "正在准备下载环境…",
    });
    try {
      const updated = await props.runWithHostKeyRetry(async () => {
        const channel = new Channel<LsInstallProgress>();
        channel.onmessage = (progress) => {
          setInstallProgress(key, progress);
        };
        return invoke<LsStatus>("ls_install", {
          host: alias,
          version: release.version,
          executionId: release.executionId || null,
          onProgress: channel,
        });
      });
      setLsStatuses(key, updated);
      showNotice("success", `已为「${selectedLsHost()?.label ?? alias}」安装语言服务器 v${release.version}。`);
    } catch (err) {
      setLsError(key, `安装失败：${String(err)}`);
    } finally {
      setLsActionBusy(key, undefined);
      setTimeout(() => {
        if (!lsActionBusy[key]) {
          setInstallProgress(key, undefined);
        }
      }, 1500);
    }
  }

  async function importOfficialLs(alias: string, candidatePath: string, version?: string | null) {
    const key = hostKey(alias);
    setLsError(key, undefined);
    setLsActionBusy(key, `import:${candidatePath}`);
    try {
      const updated = await props.runWithHostKeyRetry(() =>
        invoke<LsStatus>("ls_import_official", {
          host: alias,
          candidatePath,
          version: version ?? null,
        }),
      );
      setLsStatuses(key, updated);
      showNotice("success", "已免下载导入官方语言服务器到软件托管目录。");
    } catch (err) {
      setLsError(key, `导入失败：${String(err)}`);
    } finally {
      setLsActionBusy(key, undefined);
    }
  }

  async function activateLsVersion(alias: string, version: string) {
    const key = hostKey(alias);
    setLsError(key, undefined);
    setLsActionBusy(key, `activate:${version}`);
    try {
      const updated = await props.runWithHostKeyRetry(() =>
        invoke<LsStatus>("ls_activate", { host: alias, version }),
      );
      setLsStatuses(key, updated);
      const isOnline = props.sessions[key]?.phase === "online";
      const displayVer = formatLsVersion(version);
      showNotice(
        "success",
        isOnline
          ? `已将启用版本切换为 ${displayVer}（重新连接该客户端后生效）。`
          : `已将启用版本切换为 ${displayVer}。`,
      );
    } catch (err) {
      setLsError(key, `切换启用版本失败：${String(err)}`);
    } finally {
      setLsActionBusy(key, undefined);
    }
  }

  async function uninstallLsVersion(alias: string, version: string) {
    const displayVer = formatLsVersion(version);
    const ok = await askConfirm({
      title: "卸载语言服务器版本",
      message: `确定删除语言服务器版本 ${displayVer} 吗？删除后如需使用可重新下载或重新导入。`,
      confirmLabel: "确认删除",
      tone: "danger",
    });
    if (!ok) return;
    const key = hostKey(alias);
    setLsError(key, undefined);
    setLsActionBusy(key, `uninstall:${version}`);
    try {
      const updated = await props.runWithHostKeyRetry(() =>
        invoke<LsStatus>("ls_uninstall", { host: alias, version }),
      );
      setLsStatuses(key, updated);
      showNotice("success", `已卸载语言服务器 ${displayVer}。`);
    } catch (err) {
      setLsError(key, `卸载失败：${String(err)}`);
    } finally {
      setLsActionBusy(key, undefined);
    }
  }

  async function saveCustomLsPath(alias: string, pathValue: string | null) {
    const key = hostKey(alias);
    setLsError(key, undefined);
    setLsActionBusy(key, "customPath");
    try {
      const updated = await props.runWithHostKeyRetry(() =>
        invoke<LsStatus>("ls_set_custom_path", { host: alias, path: pathValue }),
      );
      setLsStatuses(key, updated);
      setCustomPathDraft(updated.customPath ?? "");
      showNotice("success", pathValue ? "已保存自定义 LS 路径。" : "已清除自定义 LS 路径。");
    } catch (err) {
      setLsError(key, `更新自定义路径失败：${String(err)}`);
    } finally {
      setLsActionBusy(key, undefined);
    }
  }

  async function loadSshSecurityData() {
    setSshTabError("");
    setKeyLoading(true);
    setKnownLoading(true);
    try {
      const [key, records] = await Promise.all([
        invoke<string>("app_ssh_public_key"),
        invoke<KnownHostRecord[]>("list_known_hosts"),
      ]);
      setPublicKey(key.trim());
      setKnownHosts(records);
    } catch (err) {
      setSshTabError(`加载 SSH 安全数据失败：${String(err)}`);
    } finally {
      setKeyLoading(false);
      setKnownLoading(false);
    }
  }

  async function copyAppPublicKey() {
    const key = publicKey();
    if (!key) return;
    try {
      await navigator.clipboard?.writeText(key);
      setKeyCopied(true);
      setTimeout(() => setKeyCopied(false), 1800);
    } catch {
      setSshTabError("无法写入剪贴板，请手动选中复制。");
    }
  }

  async function regenerateAppKey() {
    const ok = await askConfirm({
      title: "重新生成软件专属密钥",
      message:
        "确定重新生成软件专属 Ed25519 密钥吗？旧密钥将被永久覆盖，所有使用“软件专属密钥”的远端主机都需要重新写入新的公钥。",
      confirmLabel: "重新生成",
      tone: "danger",
    });
    if (!ok) return;
    setRegenerating(true);
    setSshTabError("");
    try {
      const nextKey = await invoke<string>("regenerate_app_ssh_key");
      setPublicKey(nextKey.trim());
      setKeyCopied(false);
    } catch (err) {
      setSshTabError(`重新生成密钥失败：${String(err)}`);
    } finally {
      setRegenerating(false);
    }
  }

  async function removeKnownHost(endpoint: string) {
    const ok = await askConfirm({
      title: "移除已知主机指纹",
      message: `确定移除已知主机「${endpoint}」的指纹记录吗？下次连接该主机时需要重新确认指纹。`,
      confirmLabel: "移除记录",
      tone: "danger",
    });
    if (!ok) return;
    setRemovingEndpoint(endpoint);
    setSshTabError("");
    try {
      await invoke("remove_known_host", { endpoint });
      setKnownHosts((prev) => prev.filter((item) => item.endpoint !== endpoint));
    } catch (err) {
      setSshTabError(`移除已知主机失败：${String(err)}`);
    } finally {
      setRemovingEndpoint(null);
    }
  }

  async function updateSettings(patch: Partial<ExtendedAppSettings>) {
    const next: ExtendedAppSettings = { ...props.settings, ...patch };
    setSavingSettings(true);
    setSettingsError("");
    setSettingsSavedHint("");
    try {
      const saved = await invoke<ExtendedAppSettings>("save_app_settings", { settings: next });
      props.onSettingsSaved(saved);
      setSettingsSavedHint("已保存");
      setTimeout(() => setSettingsSavedHint(""), 1800);
    } catch (err) {
      setSettingsError(`保存设置失败：${String(err)}`);
    } finally {
      setSavingSettings(false);
    }
  }

  async function restoreHiddenProject(hostAlias: string, projectPath: string) {
    const current = props.settings.hiddenProjects ?? {};
    const nextMap: Record<string, string[]> = {};
    for (const [k, list] of Object.entries(current)) {
      if (k === hostAlias) {
        const filtered = list.filter((p) => p !== projectPath);
        if (filtered.length > 0) nextMap[k] = filtered;
      } else if (list.length > 0) {
        nextMap[k] = list;
      }
    }
    await updateSettings({ hiddenProjects: nextMap });
    await props.onUnhideProject?.(hostAlias, projectPath);
  }

  async function restoreAllHiddenProjectsForHost(hostAlias: string) {
    const current = props.settings.hiddenProjects ?? {};
    const toRestore = current[hostAlias] ?? [];
    const nextMap: Record<string, string[]> = {};
    for (const [k, list] of Object.entries(current)) {
      if (k !== hostAlias && list.length > 0) {
        nextMap[k] = list;
      }
    }
    await updateSettings({ hiddenProjects: nextMap });
    for (const p of toRestore) {
      await props.onUnhideProject?.(hostAlias, p);
    }
  }

  function commitCompactDraft() {
    const parsed = Number.parseInt(compactDraftK().trim(), 10);
    const clampedK = Number.isFinite(parsed) && parsed > 0 ? Math.min(2000, parsed) : 0;
    const nextTokens = clampedK * 1000;
    setCompactDraftK(String(clampedK));
    if (nextTokens !== (props.settings.autoCompactTokens ?? 0)) {
      void updateSettings({ autoCompactTokens: nextTokens });
    }
  }

  function commitStallDraft() {
    const parsed = Number.parseInt(stallDraftMin().trim(), 10);
    const clamped = Number.isFinite(parsed) && parsed > 0 ? Math.min(60, parsed) : 0;
    setStallDraftMin(String(clamped));
    if (clamped !== (props.settings.stallHintMinutes ?? 5)) {
      void updateSettings({ stallHintMinutes: clamped });
    }
  }

  function lsSummaryBadge(host: Host): { text: string; tone: "ok" | "warn" | "muted" } {
    const cached = lsStatuses[hostKey(host.alias)];
    if (cached) {
      if (cached.customPath) return { text: "自定义 LS", tone: "ok" };
      if (cached.activeVersion) return { text: `LS ${formatLsVersion(cached.activeVersion)}`, tone: "ok" };
      if (!cached.supported) return { text: "需导入/配置 LS", tone: "warn" };
      return { text: "LS 未安装", tone: "muted" };
    }
    const liveVer = props.sessions[hostKey(host.alias)]?.languageServerVersion;
    if (liveVer) return { text: `LS ${formatLsVersion(liveVer)}`, tone: "ok" };
    return { text: "管理 LS", tone: "muted" };
  }

  return (
    <div class="settings-shell">
      <header class="settings-topbar">
        <div class="settings-topbar-left">
          <button type="button" class="secondary compact settings-back-btn" onClick={props.onBack}>
            <ArrowLeft size={14} />
            返回工作区
          </button>
          <div class="settings-title-group">
            <h1>配置中心</h1>
            <span>客户端与 LS、工作流偏好、自定义扩展与快捷键数据管理</span>
          </div>
        </div>
        <div class="settings-search-wrap">
          <Search size={14} class="settings-search-icon" />
          <input
            type="search"
            class="settings-search-input"
            placeholder="搜索设置项、MCP、工作流、快捷键..."
            aria-label="搜索配置项"
            value={settingsSearch()}
            onInput={(e) => setSettingsSearch(e.currentTarget.value)}
          />
          <Show when={settingsSearch().trim().length > 0}>
            <button
              type="button"
              class="settings-search-clear"
              aria-label="清空搜索"
              onClick={() => setSettingsSearch("")}
            >
              <X size={12} />
            </button>
          </Show>
        </div>
      </header>

      <Show when={settingsSearch().trim().length > 0}>
        <div class="settings-search-bar-results">
          <Show
            when={searchMatches().length > 0}
            fallback={<span class="settings-search-empty">未找到与「{settingsSearch()}」匹配的设置项</span>}
          >
            <span class="settings-search-label">快速跳转：</span>
            <For each={searchMatches()}>
              {(hit) => (
                <button
                  type="button"
                  class="settings-search-chip"
                  classList={{ active: activeTab() === hit.tab }}
                  onClick={() => setActiveTab(hit.tab)}
                >
                  {hit.title}
                </button>
              )}
            </For>
          </Show>
        </div>
      </Show>

      <div class="settings-layout">
        <nav class="settings-nav" aria-label="设置导航">
          <button
            type="button"
            class="settings-nav-item"
            classList={{ active: activeTab() === "clients" }}
            aria-current={activeTab() === "clients" ? "page" : undefined}
            onClick={() => setActiveTab("clients")}
          >
            <Cpu size={15} />
            <span>客户端与 LS</span>
            <span class="settings-nav-count">{props.hosts.length}</span>
          </button>
          <button
            type="button"
            class="settings-nav-item"
            classList={{ active: activeTab() === "ssh" }}
            aria-current={activeTab() === "ssh" ? "page" : undefined}
            onClick={() => setActiveTab("ssh")}
          >
            <KeyRound size={15} />
            <span>SSH 密钥与指纹</span>
          </button>
          <button
            type="button"
            class="settings-nav-item"
            classList={{ active: activeTab() === "workflow" }}
            aria-current={activeTab() === "workflow" ? "page" : undefined}
            onClick={() => setActiveTab("workflow")}
          >
            <Sliders size={15} />
            <span>对话与工作流</span>
          </button>
          <button
            type="button"
            class="settings-nav-item"
            classList={{ active: activeTab() === "extensions" }}
            aria-current={activeTab() === "extensions" ? "page" : undefined}
            onClick={() => setActiveTab("extensions")}
          >
            <Plug size={15} />
            <span>自定义扩展</span>
          </button>
          <button
            type="button"
            class="settings-nav-item"
            classList={{ active: activeTab() === "shortcuts_data" }}
            aria-current={activeTab() === "shortcuts_data" ? "page" : undefined}
            onClick={() => setActiveTab("shortcuts_data")}
          >
            <Keyboard size={15} />
            <span>快捷键与数据</span>
          </button>
        </nav>

        <div class="settings-content">
          {/* TAB 1: 客户端管理 */}
          <Show when={activeTab() === "clients"}>
            <section class="settings-section">
              <div class="settings-section-head">
                <div>
                  <h2>客户端管理</h2>
                  <p>支持零配置直连本机与 WSL，以及完全独立的软件内置 SSH 主机管理。</p>
                </div>
                <div class="settings-head-actions">
                  <button
                    type="button"
                    class="secondary"
                    disabled={scanning()}
                    onClick={() => void scanLocalTargets()}
                  >
                    <RefreshCw size={13} classList={{ spin: scanning() }} />
                    扫描本机 / WSL
                  </button>
                  <button
                    type="button"
                    class="secondary"
                    disabled={fetchingReleases()}
                    onClick={() => void fetchOfficialReleases()}
                  >
                    <Download size={13} classList={{ spin: fetchingReleases() }} />
                    检查官方 LS 版本
                  </button>
                  <button type="button" class="primary" onClick={props.onAddSshHost}>
                    <Plus size={14} />
                    添加 SSH 主机
                  </button>
                </div>
              </div>

              <Show when={banner()}>
                {(item) => (
                  <div class={`settings-banner ${item().kind}`}>
                    <span>{item().text}</span>
                    <button type="button" class="icon" aria-label="关闭提示" onClick={() => setBanner(null)}>
                      <X size={13} />
                    </button>
                  </div>
                )}
              </Show>

              <div class="filter-bar" role="tablist" aria-label="筛选客户端类型">
                {(
                  [
                    { id: "all", label: "全部", count: hostCounts().all },
                    { id: "local", label: "本机", count: hostCounts().local },
                    { id: "wsl", label: "WSL", count: hostCounts().wsl },
                    { id: "ssh", label: "SSH", count: hostCounts().ssh },
                  ] as const
                ).map((item) => (
                  <button
                    type="button"
                    role="tab"
                    aria-selected={filter() === item.id}
                    class="filter-pill"
                    classList={{ active: filter() === item.id }}
                    onClick={() => setFilter(item.id)}
                  >
                    <span>{item.label}</span>
                    <span class="filter-count">{item.count}</span>
                  </button>
                ))}
              </div>

              <Show
                when={filteredHosts().length > 0}
                fallback={
                  <div class="settings-empty-card">
                    <Server size={22} />
                    <p>当前筛选下暂无客户端。</p>
                    <Show when={filter() === "ssh"}>
                      <button type="button" class="primary" onClick={props.onAddSshHost}>
                        <Plus size={14} />
                        添加 SSH 主机
                      </button>
                    </Show>
                  </div>
                }
              >
                <div class="client-card-grid">
                  <For each={filteredHosts()}>
                    {(host) => {
                      const key = hostKey(host.alias);
                      const sess = () => props.sessions[key] ?? { phase: "offline" as const };
                      const phase = () => sess().phase;
                      const isConnected = () => phase() !== "offline";
                      const isBusyConnecting = () => phase() === "connecting" || phase() === "starting";
                      const isDefault = () => props.settings.defaultTarget === host.alias;
                      const isLsSelected = () => lsHostAlias() === host.alias;
                      const testState = () => testStates[key];
                      const badge = () => lsSummaryBadge(host);
                      const overrideMode = () => props.settings.hostDataDirModes?.[host.alias];
                      const activeMode = () => effectiveDataDirMode(props.settings, host.alias);
                      const isStoppingConflict = () => props.stoppingConflictHost === host.alias;

                      return (
                        <article class="client-card" classList={{ "ls-selected": isLsSelected() }}>
                          <div class="client-card-top">
                            <div class={`client-kind-icon kind-${host.kind}`}>
                              <HostKindIcon kind={host.kind} size={17} />
                            </div>
                            <div class="client-main-info">
                              <div class="client-title-row">
                                <strong>{host.label}</strong>
                                <span class={`kind-pill kind-${host.kind}`}>{hostKindLabel(host.kind)}</span>
                                <Show when={isDefault()}>
                                  <span class="default-pill">默认启动</span>
                                </Show>
                              </div>
                              <div class="client-meta-row">
                                <span class="client-endpoint">{hostEndpointSummary(host)}</span>
                                <Show when={host.kind === "ssh"}>
                                  <span class="auth-pill">{authMethodLabel(host.authMethod)}</span>
                                </Show>
                                <span class={`ls-summary-pill tone-${badge().tone}`}>
                                  <HardDrive size={11} />
                                  {badge().text}
                                </span>
                              </div>
                            </div>
                            <div class="client-phase-badge">
                              <span class={"status-dot " + phase()} />
                              <span>{t.phase[phase()]}</span>
                            </div>
                          </div>

                          <Show when={sess().conflict}>
                            {(conflict) => (
                              <div class="client-inline-note warn">
                                <span>
                                  {conflict().reason}
                                  {conflict().pid ? `（PID ${conflict().pid}）` : ""}
                                </span>
                                <Show when={conflict().commandPreview}>
                                  {(cmd) => (
                                    <code class="client-conflict-cmd" title={cmd()}>
                                      {cmd()}
                                    </code>
                                  )}
                                </Show>
                                <div class="client-conflict-actions">
                                  <button
                                    type="button"
                                    class="primary compact"
                                    disabled={isStoppingConflict()}
                                    onClick={() => void props.onConnect(host.alias)}
                                  >
                                    已关闭官方，重试共享
                                  </button>
                                  <Show when={conflict().canStopProcess && conflict().pid}>
                                    <button
                                      type="button"
                                      class="secondary compact"
                                      disabled={isStoppingConflict()}
                                      onClick={() => void props.onStopConflict(host.alias, conflict())}
                                    >
                                      {isStoppingConflict() ? "正在停止…" : `停止后台 LS (PID ${conflict().pid})`}
                                    </button>
                                  </Show>
                                  <button
                                    type="button"
                                    class="secondary compact"
                                    disabled={isStoppingConflict()}
                                    onClick={() => void props.onSetHostMode(host.alias, "isolated", true)}
                                  >
                                    长期设为隔离
                                  </button>
                                  <button
                                    type="button"
                                    class="secondary compact"
                                    disabled={isStoppingConflict()}
                                    onClick={() => void props.onConnect(host.alias, { isolated: true })}
                                  >
                                    仅本次隔离
                                  </button>
                                </div>
                              </div>
                            )}
                          </Show>

                          <Show when={sess().runtimeConflict}>
                            {(conflict) => (
                              <div class="client-inline-note warn">
                                <span>{conflict().reason}</span>
                                <div class="client-conflict-actions">
                                  <button
                                    type="button"
                                    class="secondary compact"
                                    onClick={() => void props.onDisconnect(host.alias)}
                                  >
                                    安全断开
                                  </button>
                                </div>
                              </div>
                            )}
                          </Show>

                          <Show when={sess().error}>
                            <div class="client-inline-note error">{sess().error}</div>
                          </Show>

                          <Show when={testState()?.message}>
                            <div
                              class="client-inline-note"
                              classList={{
                                success: testState()?.ok === true,
                                error: testState()?.ok === false,
                              }}
                            >
                              {testState()?.message}
                            </div>
                          </Show>

                          <div class="client-mode-row">
                            <span class="client-mode-label">数据目录</span>
                            <CustomSelect
                              class="client-mode-select"
                              compact
                              ariaLabel={`${host.label} 数据目录模式`}
                              value={overrideMode() ?? "default"}
                              options={hostDataDirModeOptions()}
                              onChange={(value) =>
                                void props.onSetHostMode(
                                  host.alias,
                                  value as DataDirMode | "default",
                                  false,
                                )
                              }
                            />
                            <span
                              class="client-mode-pill"
                              classList={{ isolated: activeMode() === "isolated" }}
                            >
                              {activeMode() === "shared" ? "共享" : "隔离"}
                            </span>
                          </div>

                          <div class="client-card-actions">
                            <button
                              type="button"
                              class="secondary compact"
                              onClick={() => props.onOpenWorkspace(host.alias)}
                            >
                              <ExternalLink size={12} />
                              打开工作区
                            </button>

                            <Show
                              when={!isConnected()}
                              fallback={
                                <button
                                  type="button"
                                  class="secondary compact"
                                  disabled={isBusyConnecting()}
                                  onClick={() => void props.onDisconnect(host.alias)}
                                >
                                  <Unplug size={12} />
                                  断开
                                </button>
                              }
                            >
                              <button
                                type="button"
                                class="primary compact"
                                disabled={isBusyConnecting()}
                                onClick={() => void props.onConnect(host.alias)}
                              >
                                <Plug size={12} />
                                连接
                              </button>
                            </Show>

                            <Show when={host.kind === "ssh"}>
                              <button
                                type="button"
                                class="secondary compact"
                                disabled={!!testState()?.busy}
                                onClick={() => void testSshHost(host)}
                              >
                                <RefreshCw size={12} classList={{ spin: !!testState()?.busy }} />
                                测试连接
                              </button>
                            </Show>

                            <button
                              type="button"
                              class="secondary compact"
                              classList={{ "active-toggle": isLsSelected() }}
                              onClick={() => void openLsManager(host.alias)}
                            >
                              <Wrench size={12} />
                              管理 LS
                            </button>

                            <Show when={host.kind === "ssh"}>
                              <div class="client-ssh-manage">
                                <button
                                  type="button"
                                  class="icon"
                                  title="编辑 SSH 主机"
                                  aria-label="编辑 SSH 主机"
                                  onClick={() => props.onEditSshHost(host)}
                                >
                                  <Pencil size={13} />
                                </button>
                                <button
                                  type="button"
                                  class="icon danger-icon"
                                  title="删除 SSH 主机"
                                  aria-label="删除 SSH 主机"
                                  disabled={deletingAlias() === host.alias}
                                  onClick={() => void deleteSshHost(host)}
                                >
                                  <Trash2 size={13} />
                                </button>
                              </div>
                            </Show>
                          </div>
                        </article>
                      );
                    }}
                  </For>
                </div>
              </Show>

              {/* Inline Detail LS Version Management Panel */}
              <Show when={selectedLsHost()}>
                {(host) => {
                  const alias = () => host().alias;
                  const key = () => hostKey(alias());
                  const status = () => selectedLsStatus();
                  const loading = () => !!lsLoading[key()];
                  const error = () => lsError[key()];
                  const busy = () => lsActionBusy[key()];
                  const progress = () => installProgress[key()];
                  const installedVersions = createMemo(() => new Set(status()?.installed.map((i) => i.version) ?? []));

                  return (
                    <div class="ls-detail-panel" ref={lsPanelRef}>
                      <div class="ls-panel-header">
                        <div class="ls-panel-title">
                          <div class={`client-kind-icon small kind-${host().kind}`}>
                            <HostKindIcon kind={host().kind} size={14} />
                          </div>
                          <div>
                            <h3>{host().label} · 语言服务器（LS）版本管理</h3>
                            <span>按目标客户端独立下载、导入、切换或卸载语言服务器二进制</span>
                          </div>
                        </div>
                        <div class="ls-panel-head-actions">
                          <button
                            type="button"
                            class="secondary compact"
                            disabled={loading()}
                            onClick={() => void loadLsStatus(alias())}
                          >
                            <RefreshCw size={12} classList={{ spin: loading() }} />
                            刷新状态
                          </button>
                          <button
                            type="button"
                            class="icon"
                            title="收起面板"
                            aria-label="收起面板"
                            onClick={() => setLsHostAlias("")}
                          >
                            <X size={15} />
                          </button>
                        </div>
                      </div>

                      <Show when={error()}>
                        <div class="notice error">{error()}</div>
                      </Show>

                      <Show
                        when={status()}
                        fallback={
                          <div class="ls-loading-state">
                            <Show when={loading()} fallback={<span>尚未获取到该客户端的 LS 状态，请点击刷新。</span>}>
                              <span class="spinner" />
                              <span>正在检测 {host().label} 上的语言服务器环境…</span>
                            </Show>
                          </div>
                        }
                      >
                        {(st) => (
                          <div class="ls-panel-body">
                            <div class="ls-overview-grid">
                              <div class="ls-stat-box">
                                <span class="ls-stat-label">目标平台</span>
                                <code>{st().platform || "未知"}</code>
                              </div>
                              <div class="ls-stat-box">
                                <span class="ls-stat-label">当前启用版本</span>
                                <strong>{st().activeVersion ? formatLsVersion(st().activeVersion!) : "未启用"}</strong>
                              </div>
                              <div class="ls-stat-box">
                                <span class="ls-stat-label">自定义路径</span>
                                <code title={st().customPath ?? undefined}>{st().customPath || "未配置"}</code>
                              </div>
                            </div>

                            <Show when={!st().supported}>
                              <div
                                class="ls-unsupported-box"
                                classList={{ info: st().installed.length > 0 || !!st().customPath }}
                              >
                                <AlertTriangle size={16} />
                                <div>
                                  <strong>
                                    {st().installed.length > 0 || st().customPath
                                      ? "当前平台暂不支持在线直连下载裸二进制"
                                      : "当前平台暂不支持在线直连下载语言服务器"}
                                  </strong>
                                  <p>
                                    {st().installed.length > 0 || st().customPath
                                      ? "当前客户端已配置可用语言服务器；如需更新版本，可在下方重新免下载导入官方新版或调整自定义路径。"
                                      : st().unsupportedReason ||
                                        "官方语言服务器裸二进制当前未覆盖此操作系统或架构，可导入本机官方 Antigravity 或配置自定义 LS 路径。"}
                                  </p>
                                </div>
                              </div>
                            </Show>

                            {/* Live Install Progress */}
                            <Show when={progress()}>
                              {(p) => (
                                <div class="ls-progress-card" role="status" aria-live="polite">
                                  <div class="ls-progress-top">
                                    <strong>
                                      {stageLabel(p().stage)} · v{p().version}
                                    </strong>
                                    <span class="ls-progress-metrics">
                                      {formatBytes(p().downloadedBytes)}
                                      <Show when={p().totalBytes}>
                                        {(total) => ` / ${formatBytes(total())}`}
                                      </Show>
                                      <Show when={p().percent != null}>
                                        {` (${Math.round(p().percent!)}%)`}
                                      </Show>
                                    </span>
                                  </div>
                                  <div class="ls-progress-track">
                                    <div
                                      class="ls-progress-fill"
                                      classList={{ indeterminate: p().percent == null && p().stage !== "done" }}
                                      style={{
                                        width:
                                          p().stage === "done"
                                            ? "100%"
                                            : p().percent != null
                                              ? `${Math.min(100, Math.max(2, p().percent!))}%`
                                              : "35%",
                                      }}
                                    />
                                  </div>
                                  <Show when={p().message}>
                                    <span class="ls-progress-msg">{p().message}</span>
                                  </Show>
                                </div>
                              )}
                            </Show>

                            {/* Official Candidates: 1-Click No-Download Import */}
                            <Show when={st().officialCandidates.length > 0}>
                              <div class="ls-import-card">
                                <div class="ls-import-head">
                                  <FolderInput size={16} />
                                  <div>
                                    <h4>检测到官方已安装的语言服务器（可免下载导入）</h4>
                                    <p>
                                      直接复制到软件托管的 <code>versions/</code> 目录，无需重新从网络下载。
                                    </p>
                                  </div>
                                </div>
                                <div class="ls-candidate-list">
                                  <For each={st().officialCandidates}>
                                    {(cand) => (
                                      <div class="ls-candidate-row">
                                        <div class="ls-candidate-info">
                                            <div class="ls-candidate-title">
                                              <strong>{cand.label}</strong>
                                              <Show when={cand.matchedVersion}>
                                                {(ver) => <span class="pill-verified">匹配 {formatLsVersion(ver())}</span>}
                                              </Show>
                                              <Show when={cand.alreadyImported}>
                                                <span class="pill-installed">已导入</span>
                                              </Show>
                                              <span class="ls-size-text">{formatBytes(cand.sizeBytes)}</span>
                                            </div>
                                            <code class="ls-path-text" title={cand.path}>
                                              {cand.path}
                                            </code>
                                          </div>
                                          <button
                                            type="button"
                                            class={cand.alreadyImported ? "secondary compact" : "primary compact"}
                                            disabled={!!busy()}
                                            onClick={() =>
                                              void importOfficialLs(alias(), cand.path, cand.matchedVersion ?? null)
                                            }
                                          >
                                            <FolderInput size={12} />
                                            {busy() === `import:${cand.path}`
                                              ? "正在导入…"
                                              : cand.alreadyImported
                                                ? "重新导入"
                                                : "免下载导入"}
                                          </button>
                                      </div>
                                    )}
                                  </For>
                                </div>
                              </div>
                            </Show>

                            {/* Installed Versions */}
                            <div class="ls-subblock">
                              <div class="ls-subblock-head">
                                <h4>已安装版本</h4>
                                <span class="count">{st().installed.length} 个版本</span>
                              </div>
                              <Show
                                when={st().installed.length > 0}
                                fallback={<p class="ls-muted-empty">该客户端暂未安装任何托管版本，可从下方目录下载安装。</p>}
                              >
                                <div class="ls-version-list">
                                  <For each={st().installed}>
                                    {(item) => (
                                      <div class="ls-version-row" classList={{ active: item.active }}>
                                        <div class="ls-version-info">
                                          <div class="ls-version-title">
                                            <strong>{formatLsVersion(item.version)}</strong>
                                            <span class={`source-pill source-${item.source}`}>
                                              {sourceLabel(item.source)}
                                            </span>
                                            <Show when={item.active}>
                                              <span class="active-pill">
                                                <CheckCircle2 size={11} />
                                                当前启用
                                              </span>
                                            </Show>
                                            <span class="ls-size-text">{formatBytes(item.sizeBytes)}</span>
                                          </div>
                                          <code class="ls-path-text" title={item.path}>
                                            {item.path}
                                          </code>
                                        </div>
                                        <div class="ls-version-actions">
                                          <Show when={!item.active}>
                                            <button
                                              type="button"
                                              class="secondary compact"
                                              disabled={!!busy()}
                                              onClick={() => void activateLsVersion(alias(), item.version)}
                                            >
                                              {busy() === `activate:${item.version}` ? "切换中…" : "设为启用"}
                                            </button>
                                          </Show>
                                          <button
                                            type="button"
                                            class="secondary compact danger-text"
                                            disabled={item.active || !!busy()}
                                            title={
                                              item.active
                                                ? "当前启用中的版本不能删除，请先切换至其他版本"
                                                : `删除 ${formatLsVersion(item.version)}`
                                            }
                                            onClick={() => void uninstallLsVersion(alias(), item.version)}
                                          >
                                            <Trash2 size={12} />
                                            {busy() === `uninstall:${item.version}` ? "删除中…" : "删除"}
                                          </button>
                                        </div>
                                      </div>
                                    )}
                                  </For>
                                </div>
                              </Show>
                            </div>

                            {/* Available Releases Catalog */}
                            <div class="ls-subblock">
                              <div class="ls-subblock-head">
                                <h4>
                                  {st().supported
                                    ? "可用版本目录 · 已验证稳定版"
                                    : "可用版本目录 · 已验证稳定版（仅支持 Linux x86_64 在线下载）"}
                                </h4>
                                <span class="count">{mergedReleases().verified.length} 个版本</span>
                              </div>
                              <div class="ls-release-list">
                                <For each={mergedReleases().verified}>
                                  {(rel) => {
                                    const alreadyInstalled = () => installedVersions().has(rel.version);
                                    return (
                                      <div class="ls-release-row">
                                        <div class="ls-release-info">
                                          <div class="ls-release-title">
                                            <strong>v{rel.version}</strong>
                                            <Show when={rel.recommended}>
                                              <span class="pill-recommended">推荐</span>
                                            </Show>
                                            <span class="pill-verified">SHA-256 校验</span>
                                            <Show when={alreadyInstalled()}>
                                              <span class="pill-installed">已安装</span>
                                            </Show>
                                          </div>
                                          <code class="ls-exec-id">Build {rel.executionId}</code>
                                        </div>
                                        <button
                                          type="button"
                                          class={alreadyInstalled() ? "secondary compact" : "primary compact"}
                                          disabled={!st().supported || !!busy()}
                                          onClick={() => void installLsRelease(alias(), rel)}
                                        >
                                          <Download size={12} />
                                          {busy() === `install:${rel.version}`
                                            ? "安装中…"
                                            : alreadyInstalled()
                                              ? "重新下载"
                                              : "下载安装"}
                                        </button>
                                      </div>
                                    );
                                  }}
                                </For>
                              </div>
                            </div>

                            <div class="ls-subblock">
                              <div class="ls-subblock-head">
                                <div>
                                  <h4>官方新版（实验）</h4>
                                  <span class="ls-subblock-note">
                                    {st().supported
                                      ? "未内置 SHA-256 白名单校验，仅供尝鲜测试"
                                      : "在线直连下载仅适用于 Linux x86_64 目标（如 WSL / SSH）"}
                                  </span>
                                </div>
                                <button
                                  type="button"
                                  class="secondary compact"
                                  disabled={!st().supported || fetchingReleases()}
                                  onClick={() => void fetchOfficialReleases()}
                                >
                                  <RefreshCw size={12} classList={{ spin: fetchingReleases() }} />
                                  拉取官方新版
                                </button>
                              </div>
                              <Show
                                when={mergedReleases().experimental.length > 0}
                                fallback={
                                  <p class="ls-muted-empty">
                                    {st().supported
                                      ? "暂无额外官方实验版本，可点击右上角“拉取官方新版”在线检查。"
                                      : "当前平台暂不支持在线拉取裸二进制，请使用上方「免下载导入」或切换至 WSL / SSH 目标。"}
                                  </p>
                                }
                              >
                                <div class="ls-release-list">
                                  <For each={mergedReleases().experimental}>
                                    {(rel) => {
                                      const alreadyInstalled = () => installedVersions().has(rel.version);
                                      return (
                                        <div class="ls-release-row">
                                          <div class="ls-release-info">
                                            <div class="ls-release-title">
                                              <strong>v{rel.version}</strong>
                                              <span class="pill-experimental">实验版</span>
                                              <Show when={alreadyInstalled()}>
                                                <span class="pill-installed">已安装</span>
                                              </Show>
                                            </div>
                                            <code class="ls-exec-id">Build {rel.executionId}</code>
                                          </div>
                                          <button
                                            type="button"
                                            class="secondary compact"
                                            disabled={!st().supported || !!busy()}
                                            onClick={() => void installLsRelease(alias(), rel)}
                                          >
                                            <Download size={12} />
                                            {busy() === `install:${rel.version}`
                                              ? "安装中…"
                                              : alreadyInstalled()
                                                ? "重新下载"
                                                : "下载安装"}
                                          </button>
                                        </div>
                                      );
                                    }}
                                  </For>
                                </div>
                              </Show>
                            </div>

                            {/* Collapsible Advanced Custom Path */}
                            <div class="ls-custom-section">
                              <button
                                type="button"
                                class="ls-custom-toggle"
                                aria-expanded={customPathOpen()}
                                onClick={() => setCustomPathOpen(!customPathOpen())}
                              >
                                <Show when={customPathOpen()} fallback={<ChevronRight size={14} />}>
                                  <ChevronDown size={14} />
                                </Show>
                                <span>高级：自定义 LS 路径</span>
                                <Show when={st().customPath}>
                                  <span class="pill-installed">已配置</span>
                                </Show>
                              </button>
                              <Show when={customPathOpen()}>
                                <div class="ls-custom-body">
                                  <p>
                                    指定该客户端上的 <code>language_server</code> 可执行文件绝对路径。留空或点击清除后恢复使用软件托管版本。
                                  </p>
                                  <div class="ls-custom-row">
                                    <input
                                      placeholder="/path/to/language_server"
                                      value={customPathDraft()}
                                      onInput={(e) => setCustomPathDraft(e.currentTarget.value)}
                                    />
                                    <button
                                      type="button"
                                      class="primary compact"
                                      disabled={busy() === "customPath"}
                                      onClick={() =>
                                        void saveCustomLsPath(alias(), customPathDraft().trim() || null)
                                      }
                                    >
                                      保存
                                    </button>
                                    <button
                                      type="button"
                                      class="secondary compact"
                                      disabled={busy() === "customPath" || !st().customPath}
                                      onClick={() => void saveCustomLsPath(alias(), null)}
                                    >
                                      清除
                                    </button>
                                  </div>
                                </div>
                              </Show>
                            </div>
                          </div>
                        )}
                      </Show>
                    </div>
                  );
                }}
              </Show>
            </section>
          </Show>

          {/* TAB 2: SSH 密钥与指纹 */}
          <Show when={activeTab() === "ssh"}>
            <section class="settings-section">
              <div class="settings-section-head">
                <div>
                  <h2>SSH 密钥与指纹</h2>
                  <p>Antigravity 独立保管软件专属 Ed25519 密钥与已知主机指纹，完全不读取或修改本机 ~/.ssh。</p>
                </div>
                <button
                  type="button"
                  class="secondary"
                  disabled={keyLoading() || knownLoading()}
                  onClick={() => void loadSshSecurityData()}
                >
                  <RefreshCw size={13} classList={{ spin: keyLoading() || knownLoading() }} />
                  刷新
                </button>
              </div>

              <Show when={sshTabError()}>
                <div class="notice error">{sshTabError()}</div>
              </Show>

              <div class="settings-card">
                <div class="settings-card-head">
                  <div class="settings-card-title">
                    <KeyRound size={16} />
                    <div>
                      <h3>软件专属 Ed25519 公钥</h3>
                      <p>将此公钥添加到远端主机的 <code>~/.ssh/authorized_keys</code> 即可使用“软件专属密钥”认证。</p>
                    </div>
                  </div>
                  <div class="settings-card-actions">
                    <button
                      type="button"
                      class="secondary compact"
                      disabled={!publicKey()}
                      onClick={() => void copyAppPublicKey()}
                    >
                      <Show when={keyCopied()} fallback={<><Copy size={12} /> 复制公钥</>}>
                        <Check size={12} /> 已复制
                      </Show>
                    </button>
                    <button
                      type="button"
                      class="secondary compact danger-text"
                      disabled={regenerating()}
                      onClick={() => void regenerateAppKey()}
                    >
                      <RotateCcw size={12} classList={{ spin: regenerating() }} />
                      {regenerating() ? "正在生成…" : "重新生成密钥"}
                    </button>
                  </div>
                </div>
                <pre class="pubkey-code large">
                  {keyLoading() ? "正在读取软件专属公钥…" : publicKey() || "尚未生成公钥"}
                </pre>
                <div class="settings-card-footnote">
                  <ShieldCheck size={13} />
                  <span>私钥仅保存在应用配置目录中（0600 权限），与系统 ~/.ssh 密钥完全隔离。</span>
                </div>
              </div>

              <div class="settings-card">
                <div class="settings-card-head">
                  <div class="settings-card-title">
                    <ShieldCheck size={16} />
                    <div>
                      <h3>已知主机指纹（应用独立 known_hosts）</h3>
                      <p>已信任的 SSH 服务器公钥指纹列表；如服务器重装导致指纹变更，可在此移除旧记录。</p>
                    </div>
                  </div>
                  <span class="count">{knownHosts().length} 条记录</span>
                </div>

                <Show
                  when={knownHosts().length > 0}
                  fallback={
                    <p class="ls-muted-empty">
                      {knownLoading() ? "正在加载已知主机记录…" : "暂无已信任的 SSH 主机指纹记录。"}
                    </p>
                  }
                >
                  <div class="known-hosts-table-wrap">
                    <table class="known-hosts-table">
                      <thead>
                        <tr>
                          <th>主机端点</th>
                          <th>算法</th>
                          <th>SHA-256 指纹</th>
                          <th class="col-action">操作</th>
                        </tr>
                      </thead>
                      <tbody>
                        <For each={knownHosts()}>
                          {(record) => (
                            <tr>
                              <td>
                                <code>{record.endpoint}</code>
                              </td>
                              <td>
                                <span class="algo-pill">{record.algorithm}</span>
                              </td>
                              <td>
                                <code class="fp-cell" title={record.fingerprint}>
                                  {record.fingerprint}
                                </code>
                              </td>
                              <td class="col-action">
                                <button
                                  type="button"
                                  class="secondary compact danger-text"
                                  disabled={removingEndpoint() === record.endpoint}
                                  onClick={() => void removeKnownHost(record.endpoint)}
                                >
                                  <Trash2 size={12} />
                                  移除
                                </button>
                              </td>
                            </tr>
                          )}
                        </For>
                      </tbody>
                    </table>
                  </div>
                </Show>
              </div>
            </section>
          </Show>

          {/* TAB 3: 对话与工作流 */}
          <Show when={activeTab() === "workflow"}>
            <section class="settings-section">
              <div class="settings-section-head">
                <div>
                  <h2>对话与工作流</h2>
                  <p>集中配置发送键、默认模型与推理力度、建议胶囊、审批策略、外观与缓存保护。</p>
                </div>
                <Show when={settingsSavedHint()}>
                  <span class="saved-indicator">
                    <Check size={13} />
                    {settingsSavedHint()}
                  </span>
                </Show>
              </div>

              <Show when={settingsError()}>
                <div class="notice error">{settingsError()}</div>
              </Show>

              {/* 对话与工作流核心偏好 */}
              <div class="settings-card">
                <div class="settings-card-head">
                  <div class="settings-card-title">
                    <MessageSquare size={16} />
                    <div>
                      <h3>对话输入与默认行为</h3>
                      <p>立即同步到主输入框与新建会话流程，跨重启自动保存。</p>
                    </div>
                  </div>
                </div>

                <div class="general-setting-row">
                  <div class="general-setting-info">
                    <strong>消息发送快捷键</strong>
                    <p>切换输入框中 Enter 与 Ctrl+Enter 的发送/换行行为。</p>
                  </div>
                  <CustomSelect
                    class="settings-select"
                    ariaLabel="消息发送快捷键"
                    value={props.settings.sendShortcut || "enter"}
                    options={SEND_SHORTCUT_OPTIONS}
                    disabled={savingSettings()}
                    onChange={(value) => void updateSettings({ sendShortcut: value })}
                  />
                </div>

                <div class="general-divider" />

                <div class="general-setting-row">
                  <div class="general-setting-info">
                    <strong>新对话默认模型</strong>
                    <p>连接目标主机后优先选中的模型（该主机无此模型时自动回退默认模型）。</p>
                  </div>
                  <CustomSelect
                    class="settings-select"
                    ariaLabel="新对话默认模型"
                    value={props.settings.defaultModel || ""}
                    options={defaultModelOptions()}
                    disabled={savingSettings()}
                    onChange={(value) => void updateSettings({ defaultModel: value })}
                  />
                </div>

                <div class="general-divider" />

                <div class="general-setting-row">
                  <div class="general-setting-info">
                    <strong>默认推理力度</strong>
                    <p>启动应用后默认应用的思考深度档位（仍可在输入框随时切换）。</p>
                  </div>
                  <CustomSelect
                    class="settings-select"
                    ariaLabel="默认推理力度"
                    value={props.settings.defaultEffort || ""}
                    options={DEFAULT_EFFORT_OPTIONS}
                    disabled={savingSettings()}
                    onChange={(value) => void updateSettings({ defaultEffort: value })}
                  />
                </div>

                <div class="general-divider" />

                <div class="general-setting-row">
                  <div class="general-setting-info">
                    <strong>显示回复建议胶囊</strong>
                    <p>在输入框上方展示助手给出的快捷下一步按钮，点击即可发送或填入。</p>
                  </div>
                  <label class="switch" aria-label="显示回复建议胶囊">
                    <input
                      type="checkbox"
                      checked={props.settings.showReplySuggestions ?? true}
                      disabled={savingSettings()}
                      onChange={(e) =>
                        void updateSettings({ showReplySuggestions: e.currentTarget.checked })
                      }
                    />
                    <span class="switch-slider" />
                  </label>
                </div>

                <div class="general-divider" />

                <div class="general-setting-row">
                  <div class="general-setting-info">
                    <strong>工具审批策略</strong>
                    <p>控制助手请求执行终端命令或敏感改动时的确认方式。</p>
                  </div>
                  <CustomSelect
                    class="settings-select"
                    ariaLabel="工具审批策略"
                    value={props.settings.approvalPolicy || "ask"}
                    options={APPROVAL_POLICY_OPTIONS}
                    disabled={savingSettings()}
                    onChange={(value) => void updateSettings({ approvalPolicy: value })}
                  />
                </div>

                <div class="general-divider" />

                <div class="general-setting-block">
                  <div class="general-setting-row">
                    <div class="general-setting-info">
                      <strong>长粘贴文本自动折叠阈值</strong>
                      <p>粘贴超过指定字数时自动收成紧凑文本胶囊，设为关闭则始终直接展开粘贴。</p>
                    </div>
                    <div class="general-preset-group" role="group" aria-label="长粘贴折叠阈值">
                      <For each={PASTE_COLLAPSE_PRESETS}>
                        {(preset) => (
                          <button
                            type="button"
                            class="secondary compact"
                            classList={{
                              active: (props.settings.pasteCollapseThreshold ?? 600) === preset.value,
                            }}
                            disabled={savingSettings()}
                            onClick={() =>
                              void updateSettings({ pasteCollapseThreshold: preset.value })
                            }
                          >
                            {preset.label}
                          </button>
                        )}
                      </For>
                    </div>
                  </div>
                </div>
              </div>

              {/* 外观与插件扩展（预留） */}
              <div class="settings-card">
                <div class="settings-card-head">
                  <div class="settings-card-title">
                    <Palette size={16} />
                    <div>
                      <h3>外观与插件扩展</h3>
                      <p>支持浅色、暗色与跟随系统三种内置模式，并已为后续插件体系预留主题扩展口子。</p>
                    </div>
                  </div>
                </div>

                <div class="general-setting-row">
                  <div class="general-setting-info">
                    <strong>外观主题</strong>
                    <p>默认跟随系统外观，自动联动界面、代码编辑器与终端配色。</p>
                  </div>
                  <ThemeToggle variant="segmented" />
                </div>

                <div class="general-reserved-card">
                  <div class="general-reserved-head">
                    <div class="general-reserved-title">
                      <Sparkles size={14} />
                      <strong>主题与插件扩展口子已预留</strong>
                    </div>
                    <div class="general-reserved-pills">
                      <span class="general-reserved-pill accent">Phase 4 预留</span>
                      <span class="general-reserved-pill">
                        当前预设：{props.settings.themePreset || "default"}
                      </span>
                    </div>
                  </div>
                  <p>
                    当前版本专注于稳定内置的浅色、暗色与跟随系统主题；自定义视觉 Token（<code>--surface-alpha</code>、<code>--backdrop-blur</code>、<code>--user-bubble-bg</code>、<code>--ambient-gradient</code>、<code>--composer-beam</code>）与壁纸槽位 <code>.ag-wallpaper-slot</code> 及 <code>applyCustomThemeTokens()</code> 接口均已就绪，后续将随插件宿主统一接入。
                  </p>
                </div>
              </div>

              {/* 启动、连接与数据目录 */}
              <div class="settings-card">
                <div class="general-setting-row">
                  <div class="general-setting-info">
                    <strong>启动时自动连接默认客户端</strong>
                    <p>打开应用时自动选中并连接下方的默认客户端（默认优先本机直连）。</p>
                  </div>
                  <label class="switch" aria-label="启动时自动连接默认客户端">
                    <input
                      type="checkbox"
                      checked={props.settings.autoConnect}
                      disabled={savingSettings()}
                      onChange={(e) => void updateSettings({ autoConnect: e.currentTarget.checked })}
                    />
                    <span class="switch-slider" />
                  </label>
                </div>

                <div class="general-divider" />

                <div class="general-setting-row">
                  <div class="general-setting-info">
                    <strong>默认启动客户端</strong>
                    <p>应用启动后默认打开与自动连接的目标客户端。</p>
                  </div>
                  <CustomSelect
                    class="settings-select"
                    ariaLabel="默认启动客户端"
                    value={props.settings.defaultTarget}
                    options={defaultTargetOptions()}
                    placeholder="暂无可用客户端"
                    disabled={savingSettings() || props.hosts.length === 0}
                    onChange={(value) => void updateSettings({ defaultTarget: value })}
                  />
                </div>

                <div class="general-divider" />

                <div class="general-setting-block">
                  <div class="general-setting-info">
                    <strong>默认历史记录与数据目录模式</strong>
                    <p>
                      控制启动语言服务器时默认使用的 <code>--app_data_dir</code>。可在「客户端管理」里为单个客户端（如 WSL）单独覆盖，重连后生效。
                    </p>
                  </div>
                  <div class="data-dir-options" role="radiogroup" aria-label="历史记录与数据目录模式">
                    <button
                      type="button"
                      role="radio"
                      aria-checked={props.settings.dataDirMode === "shared"}
                      class="data-dir-option"
                      classList={{ active: props.settings.dataDirMode === "shared" }}
                      disabled={savingSettings()}
                      onClick={() => void updateSettings({ dataDirMode: "shared" })}
                    >
                      <div class="data-dir-option-head">
                        <strong>共享官方目录（推荐）</strong>
                        <code>antigravity</code>
                      </div>
                      <span>
                        与官方 Antigravity 共用历史对话、brain 与规则；连接前自动检测官方进程并在冲突时温和拦截，不影响 WSL / SSH。
                      </span>
                    </button>
                    <button
                      type="button"
                      role="radio"
                      aria-checked={props.settings.dataDirMode === "isolated"}
                      class="data-dir-option"
                      classList={{ active: props.settings.dataDirMode === "isolated" }}
                      disabled={savingSettings()}
                      onClick={() => void updateSettings({ dataDirMode: "isolated" })}
                    >
                      <div class="data-dir-option-head">
                        <strong>独立隔离目录</strong>
                        <code>antigravity-desktop</code>
                      </div>
                      <span>数据完全独立存储，可与官方 Antigravity 同时双开且零并发锁冲突。</span>
                    </button>
                  </div>
                </div>
              </div>

              {/* 外部编辑器、桌面通知与托盘 */}
              <div class="settings-card">
                <div class="settings-card-head">
                  <div class="settings-card-title">
                    <Code2 size={16} />
                    <div>
                      <h3>外部编辑器与桌面交互</h3>
                      <p>配置跳转打开代码的默认编辑器、后台任务桌面通知与系统托盘驻留行为。</p>
                    </div>
                  </div>
                </div>

                <div class="general-setting-row">
                  <div class="general-setting-info">
                    <strong>外部编辑器选择</strong>
                    <p>点击文件路径或在工作区菜单中选择「在外部编辑器打开」时优先调用的 IDE。</p>
                  </div>
                  <CustomSelect
                    class="settings-select"
                    ariaLabel="外部编辑器选择"
                    value={props.settings.externalEditor || "auto"}
                    options={EXTERNAL_EDITOR_OPTIONS}
                    disabled={savingSettings()}
                    onChange={(value) => void updateSettings({ externalEditor: value })}
                  />
                </div>

                <div class="general-divider" />

                <div class="general-setting-row">
                  <div class="general-setting-info">
                    <strong>关闭窗口时最小化到系统托盘</strong>
                    <p>关闭主窗口时不立即退出进程，保持语言服务器在线以便后台任务持续执行。</p>
                  </div>
                  <label class="switch" aria-label="关闭窗口时最小化到系统托盘">
                    <input
                      type="checkbox"
                      checked={props.settings.minimizeToTray ?? false}
                      disabled={savingSettings()}
                      onChange={(e) =>
                        void updateSettings({ minimizeToTray: e.currentTarget.checked })
                      }
                    />
                    <span class="switch-slider" />
                  </label>
                </div>
              </div>

              {/* 上下文与缓存保护 */}
              <div class="settings-card">
                <div class="settings-card-head">
                  <div class="settings-card-title">
                    <Flame size={16} />
                    <div>
                      <h3>上下文与缓存保护</h3>
                      <p>优化长会话上下文体积与 Prompt 缓存命中率，并在配额偏低或卡顿时及时预警。</p>
                    </div>
                  </div>
                </div>

                <div class="general-setting-row">
                  <div class="general-setting-info">
                    <strong>Prompt 缓存保活 (Cache Keepalive)</strong>
                    <p>对话短暂停顿期间按需发送轻量保活，减少 5 分钟缓存冷却后的重复上下文开销。</p>
                  </div>
                  <label class="switch" aria-label="启用 Prompt 缓存保活">
                    <input
                      type="checkbox"
                      checked={props.settings.cacheKeepaliveEnabled ?? false}
                      disabled={savingSettings()}
                      onChange={(e) =>
                        void updateSettings({ cacheKeepaliveEnabled: e.currentTarget.checked })
                      }
                    />
                    <span class="switch-slider" />
                  </label>
                </div>

                <div class="general-divider" />

                <div class="general-setting-block">
                  <div class="general-setting-row">
                    <div class="general-setting-info">
                      <strong>自动压缩阈值 (Auto-Compact)</strong>
                      <p>上下文 Token 达到该阈值时提示或自动触发精简压缩，设为 0 表示关闭。</p>
                    </div>
                    <div class="general-number-field">
                      <input
                        type="number"
                        min="0"
                        max="2000"
                        step="10"
                        aria-label="自动压缩阈值（千 Token）"
                        value={compactDraftK()}
                        disabled={savingSettings()}
                        onInput={(e) => setCompactDraftK(e.currentTarget.value)}
                        onBlur={commitCompactDraft}
                        onKeyDown={(e) => {
                          if (e.key === "Enter") commitCompactDraft();
                        }}
                      />
                      <span class="general-number-unit">K tokens</span>
                    </div>
                  </div>
                  <div class="general-preset-row" role="group" aria-label="自动压缩快捷预设">
                    <For each={AUTO_COMPACT_PRESETS}>
                      {(preset) => (
                        <button
                          type="button"
                          class="general-preset-btn"
                          classList={{ active: (props.settings.autoCompactTokens ?? 0) === preset.value }}
                          disabled={savingSettings()}
                          onClick={() => void updateSettings({ autoCompactTokens: preset.value })}
                        >
                          {preset.label}
                        </button>
                      )}
                    </For>
                  </div>
                </div>

                <div class="general-divider" />

                <div class="general-setting-row">
                  <div class="general-setting-info">
                    <strong>低配额预警阈值</strong>
                    <p>任意活跃模型池剩余配额不高于此比例时，在额度面板与状态栏展示低配额预警。</p>
                  </div>
                  <div class="general-range-control">
                    <input
                      type="range"
                      min="5"
                      max="50"
                      step="5"
                      aria-label="低配额预警百分比"
                      value={props.settings.lowQuotaAlertPercent ?? 15}
                      disabled={savingSettings()}
                      onChange={(e) =>
                        void updateSettings({
                          lowQuotaAlertPercent: Number.parseInt(e.currentTarget.value, 10) || 15,
                        })
                      }
                    />
                    <span class="general-range-badge">
                      {props.settings.lowQuotaAlertPercent ?? 15}%
                    </span>
                  </div>
                </div>

                <div class="general-divider" />

                <div class="general-setting-block">
                  <div class="general-setting-row">
                    <div class="general-setting-info">
                      <strong>长时无响应卡顿提示</strong>
                      <p>流式输出超过设定分钟数没有任何新事件时展示排查与复制诊断提示，0 表示关闭。</p>
                    </div>
                    <div class="general-number-field">
                      <input
                        type="number"
                        min="0"
                        max="60"
                        step="1"
                        aria-label="长时无响应提示分钟数"
                        value={stallDraftMin()}
                        disabled={savingSettings()}
                        onInput={(e) => setStallDraftMin(e.currentTarget.value)}
                        onBlur={commitStallDraft}
                        onKeyDown={(e) => {
                          if (e.key === "Enter") commitStallDraft();
                        }}
                      />
                      <span class="general-number-unit">分钟</span>
                    </div>
                  </div>
                  <div class="general-preset-row" role="group" aria-label="卡顿提示快捷预设">
                    <For each={STALL_HINT_PRESETS}>
                      {(preset) => (
                        <button
                          type="button"
                          class="general-preset-btn"
                          classList={{ active: (props.settings.stallHintMinutes ?? 5) === preset.value }}
                          disabled={savingSettings()}
                          onClick={() => void updateSettings({ stallHintMinutes: preset.value })}
                        >
                          {preset.label}
                        </button>
                      )}
                    </For>
                  </div>
                </div>
              </div>

              {/* 已隐藏项目管理 */}
              <div class="settings-card">
                <div class="settings-card-head">
                  <div class="settings-card-title">
                    <EyeOff size={16} />
                    <div>
                      <h3>已隐藏项目管理</h3>
                      <p>管理在左侧工作区列表中手动隐藏的项目目录，随时可一键恢复显示。</p>
                    </div>
                  </div>
                  <span class="count">{totalHiddenProjects()} 个已隐藏</span>
                </div>

                <Show
                  when={hiddenProjectGroups().length > 0}
                  fallback={
                    <p class="ls-muted-empty">
                      暂无已隐藏项目。在左侧边栏项目右键菜单中点击「隐藏项目」后，可随时在此恢复显示。
                    </p>
                  }
                >
                  <div class="hidden-projects-groups">
                    <For each={hiddenProjectGroups()}>
                      {(group) => (
                        <div class="hidden-project-group">
                          <div class="hidden-project-group-head">
                            <div class="hidden-project-host">
                              <HostKindIcon kind={group.kind} size={14} />
                              <strong>{group.label}</strong>
                              <Show when={group.knownHost}>
                                <span class={`kind-pill kind-${group.kind}`}>
                                  {hostKindLabel(group.kind)}
                                </span>
                              </Show>
                              <span class="count">{group.paths.length} 项</span>
                            </div>
                            <Show when={group.paths.length > 1}>
                              <button
                                type="button"
                                class="secondary compact"
                                disabled={savingSettings()}
                                onClick={() => void restoreAllHiddenProjectsForHost(group.alias)}
                              >
                                <Eye size={12} />
                                恢复该主机全部
                              </button>
                            </Show>
                          </div>
                          <div class="hidden-project-list">
                            <For each={group.paths}>
                              {(projectPath) => (
                                <div class="hidden-project-row">
                                  <code class="hidden-project-path" title={projectPath}>
                                    {projectPath}
                                  </code>
                                  <button
                                    type="button"
                                    class="secondary compact"
                                    disabled={savingSettings()}
                                    onClick={() => void restoreHiddenProject(group.alias, projectPath)}
                                  >
                                    <Eye size={12} />
                                    恢复显示
                                  </button>
                                </div>
                              )}
                            </For>
                          </div>
                        </div>
                      )}
                    </For>
                  </div>
                </Show>
              </div>

              <div class="settings-card">
                <div class="settings-card-head">
                  <div class="settings-card-title">
                    <Download size={16} />
                    <div>
                      <h3>应用版本与更新</h3>
                      <p>检查 Antigravity 桌面端的新版本发布。</p>
                    </div>
                  </div>
                </div>
                <AppUpdater variant="panel" autoCheck={false} />
              </div>
            </section>
          </Show>

          {/* TAB 4: 自定义扩展 */}
          <Show when={activeTab() === "extensions"}>
            <SettingsExtensionsTab
              hosts={props.hosts}
              defaultHost={props.activeHost || props.settings.defaultTarget || "local"}
              searchQuery={settingsSearch()}
            />
          </Show>

          {/* TAB 5: 快捷键与数据 */}
          <Show when={activeTab() === "shortcuts_data"}>
            <SettingsShortcutsDataTab
              settings={props.settings}
              savingSettings={savingSettings()}
              onUpdateSettings={updateSettings}
              searchQuery={settingsSearch()}
            />
          </Show>
        </div>
      </div>
    </div>
  );
}
