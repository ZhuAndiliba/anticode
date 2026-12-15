import { invoke } from "@tauri-apps/api/core";
import {
  Activity,
  AlertCircle,
  ArchiveRestore,
  Camera,
  Check,
  CheckCircle2,
  Clock,
  Copy,
  Cpu,
  Download,
  ExternalLink,
  FileCode2,
  FileText,
  Plug,
  Puzzle,
  RefreshCw,
  RotateCcw,
  ScrollText,
  Search,
  Server,
  ShieldCheck,
  Sparkles,
  Stethoscope,
  X,
} from "lucide-solid";
import {
  createEffect,
  createMemo,
  createSignal,
  For,
  Match,
  onCleanup,
  Show,
  Switch,
} from "solid-js";
import { formatBytes } from "../types";
import { askConfirm } from "./ConfirmDialog";
import "./DiagnosticsPanel.css";

export type DiagnosticsTab = "customizations" | "recovery" | "memory" | "logs";

export type McpServerItem = {
  name: string;
  command: string;
  args: string[];
  enabled: boolean;
  sourcePath: string;
  statusNote: string;
};

export type CustomItem = {
  name: string;
  kind: string;
  path: string;
  description: string;
  enabled: boolean;
};

export type CustomizationInventory = {
  mcpServers: McpServerItem[];
  skills: CustomItem[];
  rules: CustomItem[];
  workflows: CustomItem[];
  plugins: CustomItem[];
};

export type OrphanConversation = {
  cascadeId: string;
  path: string;
  sizeBytes: number;
  modifiedAt: string;
};

export type SnapshotResult = {
  snapshotPath: string;
  count: number;
};

export type LsMemoryInfo = {
  pid?: number | null;
  rssBytes: number;
  host: string;
  version: string;
  processName: string;
  sampledAtMs: number;
};

export type DiagnosticsPanelProps = {
  visible?: boolean;
  mode?: "panel" | "modal";
  initialTab?: DiagnosticsTab;
  host: string;
  hostLabel?: string;
  online: boolean;
  activeStreams?: number;
  onClose?: () => void;
  onConnect?: () => void;
  onOpenConversation?: (cascadeId: string) => void;
  onExportConversation?: (cascadeId: string) => Promise<void> | void;
  onLsRestarted?: (host: string) => void;
};

type CustomCategoryFilter = "all" | "mcp" | "skills" | "rules" | "workflows" | "plugins";
type LogLevelFilter = "all" | "error" | "warn" | "info";

const SMOOTH_RESTART_COOLDOWN_MS = 10 * 60 * 1000;
const MEMORY_WARN_BYTES = 1.5 * 1024 * 1024 * 1024;
const MEMORY_DANGER_BYTES = 3.0 * 1024 * 1024 * 1024;
const MEMORY_GAUGE_MAX_BYTES = 4.0 * 1024 * 1024 * 1024;

function formatTimestampMs(ms?: number | null): string {
  if (!ms || !Number.isFinite(ms)) return "--";
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return "--";
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}:${String(d.getSeconds()).padStart(2, "0")}`;
}

function formatModifiedTime(raw?: string | null): string {
  if (!raw) return "未知时间";
  const ms = Date.parse(raw);
  if (!Number.isFinite(ms)) return raw;
  const d = new Date(ms);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  return `${y}-${m}-${day} ${hh}:${mm}`;
}

function formatCooldown(ms: number): string {
  const secs = Math.max(0, Math.ceil(ms / 1000));
  const m = Math.floor(secs / 60);
  const s = secs % 60;
  return `${m} 分 ${String(s).padStart(2, "0")} 秒`;
}

function memoryTone(rssBytes: number): { tone: "ok" | "warn" | "danger"; label: string } {
  if (rssBytes >= MEMORY_DANGER_BYTES) return { tone: "danger", label: "占用偏高，建议平滑重启" };
  if (rssBytes >= MEMORY_WARN_BYTES) return { tone: "warn", label: "中等占用" };
  return { tone: "ok", label: "运行轻盈" };
}

function classifyLogLine(line: string): "error" | "warn" | "info" | "plain" {
  const upper = line.toUpperCase();
  if (upper.includes("ERROR") || upper.includes("PANIC") || upper.includes("FATAL")) return "error";
  if (upper.includes("WARN")) return "warn";
  if (upper.includes("INFO")) return "info";
  return "plain";
}

function triggerMarkdownDownload(filename: string, content: string): void {
  const blob = new Blob([content], { type: "text/markdown;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function DiagnosticsPanel(props: DiagnosticsPanelProps) {
  const isVisible = () => props.visible ?? true;
  const isModal = () => props.mode === "modal";

  const [activeTab, setActiveTab] = createSignal<DiagnosticsTab>(
    props.initialTab ?? "customizations",
  );
  const [notice, setNotice] = createSignal<{ kind: "success" | "warn" | "error"; text: string } | null>(null);
  const [copiedId, setCopiedId] = createSignal<string | null>(null);

  // Tab 1: Customizations state
  const [inventory, setInventory] = createSignal<CustomizationInventory | null>(null);
  const [customLoading, setCustomLoading] = createSignal(false);
  const [customError, setCustomError] = createSignal("");
  const [customSearch, setCustomSearch] = createSignal("");
  const [customFilter, setCustomFilter] = createSignal<CustomCategoryFilter>("all");
  const [togglingMcp, setTogglingMcp] = createSignal<string | null>(null);

  // Tab 2: Recovery state
  const [orphans, setOrphans] = createSignal<OrphanConversation[]>([]);
  const [orphansLoaded, setOrphansLoaded] = createSignal(false);
  const [recoveryLoading, setRecoveryLoading] = createSignal(false);
  const [recoveryError, setRecoveryError] = createSignal("");
  const [exportingId, setExportingId] = createSignal<string | null>(null);
  const [snapshotting, setSnapshotting] = createSignal(false);
  const [lastSnapshot, setLastSnapshot] = createSignal<SnapshotResult | null>(null);

  // Tab 3: Memory Guard state
  const [memoryInfo, setMemoryInfo] = createSignal<LsMemoryInfo | null>(null);
  const [memoryLoading, setMemoryLoading] = createSignal(false);
  const [memoryError, setMemoryError] = createSignal("");
  const [autoPollMemory, setAutoPollMemory] = createSignal(false);
  const [restarting, setRestarting] = createSignal(false);
  const [cooldownUntilMs, setCooldownUntilMs] = createSignal<number>(0);
  const [nowMs, setNowMs] = createSignal(Date.now());

  // Tab 4: App Log state
  const [logText, setLogText] = createSignal("");
  const [logLines, setLogLines] = createSignal<number>(200);
  const [logLoading, setLogLoading] = createSignal(false);
  const [logError, setLogError] = createSignal("");
  const [logSearch, setLogSearch] = createSignal("");
  const [logLevel, setLogLevel] = createSignal<LogLevelFilter>("all");
  const [copyingReport, setCopyingReport] = createSignal(false);

  let customLoadedHost = "";
  let recoveryLoadedHost = "";
  let memoryLoadedHost = "";
  let logLoadedOnce = false;

  createEffect(() => {
    if (props.initialTab) {
      setActiveTab(props.initialTab);
    }
  });

  // Close modal on Escape
  createEffect(() => {
    if (!isVisible() || !isModal() || !props.onClose) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        props.onClose?.();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    onCleanup(() => window.removeEventListener("keydown", onKeyDown));
  });

  // Reset per-host caches when host changes
  createEffect(() => {
    const h = props.host;
    if (customLoadedHost && customLoadedHost !== h) {
      customLoadedHost = "";
      setInventory(null);
      setCustomError("");
    }
    if (recoveryLoadedHost && recoveryLoadedHost !== h) {
      recoveryLoadedHost = "";
      setOrphans([]);
      setOrphansLoaded(false);
      setRecoveryError("");
      setLastSnapshot(null);
    }
    if (memoryLoadedHost && memoryLoadedHost !== h) {
      memoryLoadedHost = "";
      setMemoryInfo(null);
      setMemoryError("");
    }
  });

  // Auto-load active tab data when visible
  createEffect(() => {
    if (!isVisible()) return;
    const tab = activeTab();
    const host = props.host;
    if (tab === "customizations" && host && customLoadedHost !== host) {
      void loadCustomizations(true);
    } else if (tab === "recovery" && host && recoveryLoadedHost !== host) {
      void scanOrphans(true);
    } else if (tab === "memory" && host && props.online && memoryLoadedHost !== host) {
      void loadMemory(true);
    } else if (tab === "logs" && !logLoadedOnce) {
      void loadLogs(true);
    }
  });

  // Optional 5-second memory polling when enabled on memory tab
  createEffect(() => {
    if (!isVisible() || activeTab() !== "memory" || !autoPollMemory() || !props.online || !props.host) {
      return;
    }
    const timer = window.setInterval(() => {
      void loadMemory(true, true);
    }, 5000);
    onCleanup(() => window.clearInterval(timer));
  });

  // Live cooldown countdown ticker
  createEffect(() => {
    const until = cooldownUntilMs();
    if (!isVisible() || until <= Date.now()) return;
    setNowMs(Date.now());
    const timer = window.setInterval(() => {
      const t = Date.now();
      setNowMs(t);
      if (t >= until) {
        window.clearInterval(timer);
      }
    }, 1000);
    onCleanup(() => window.clearInterval(timer));
  });

  function showBanner(kind: "success" | "warn" | "error", text: string) {
    setNotice({ kind, text });
  }

  async function copyText(id: string, text: string) {
    try {
      await navigator.clipboard?.writeText(text);
      setCopiedId(id);
      window.setTimeout(() => {
        if (copiedId() === id) setCopiedId(null);
      }, 1600);
    } catch {
      showBanner("error", "无法写入剪贴板，请检查系统剪贴板权限。");
    }
  }

  async function loadCustomizations(force = false) {
    const host = props.host;
    if (!host) return;
    if (!force && customLoadedHost === host && inventory()) return;
    setCustomLoading(true);
    setCustomError("");
    try {
      const data = await invoke<CustomizationInventory>("list_customizations", { host });
      // A slower reply for a previously selected host must not replace this host's data.
      if (props.host !== host) return;
      customLoadedHost = host;
      setInventory(data);
    } catch (err) {
      setCustomError(`读取自定义与扩展清单失败：${String(err)}`);
    } finally {
      setCustomLoading(false);
    }
  }

  async function handleToggleMcp(server: McpServerItem, nextEnabled: boolean) {
    const host = props.host;
    if (!host) return;
    setTogglingMcp(server.name);
    setCustomError("");
    try {
      await invoke("toggle_mcp_server", {
        host,
        name: server.name,
        enabled: nextEnabled,
      });
      setInventory((prev) => {
        if (!prev) return prev;
        return {
          ...prev,
          mcpServers: prev.mcpServers.map((item) =>
            item.name === server.name ? { ...item, enabled: nextEnabled } : item,
          ),
        };
      });
      showBanner(
        "success",
        `已${nextEnabled ? "启用" : "停用"} MCP 服务器「${server.name}」（重连或重启 LS 后生效）。`,
      );
    } catch (err) {
      setCustomError(`切换 MCP 服务器「${server.name}」状态失败：${String(err)}`);
    } finally {
      setTogglingMcp(null);
    }
  }

  async function scanOrphans(force = false) {
    const host = props.host;
    if (!host) return;
    if (!force && recoveryLoadedHost === host && orphansLoaded()) return;
    setRecoveryLoading(true);
    setRecoveryError("");
    try {
      const list = await invoke<OrphanConversation[]>("scan_orphan_conversations", { host });
      // A slower reply for a previously selected host must not replace this host's data.
      if (props.host !== host) return;
      recoveryLoadedHost = host;
      setOrphans(list);
      setOrphansLoaded(true);
    } catch (err) {
      setRecoveryError(`扫描磁盘孤立会话失败：${String(err)}`);
    } finally {
      setRecoveryLoading(false);
    }
  }

  async function createIndexSnapshot() {
    const host = props.host;
    if (!host) return;
    setSnapshotting(true);
    setRecoveryError("");
    try {
      const result = await invoke<SnapshotResult>("snapshot_conversation_index", { host });
      setLastSnapshot(result);
      showBanner(
        "success",
        `已生成会话索引快照，共记录 ${result.count} 条会话。`,
      );
    } catch (err) {
      setRecoveryError(`生成索引快照失败：${String(err)}`);
    } finally {
      setSnapshotting(false);
    }
  }

  async function handleExportOrphan(item: OrphanConversation) {
    setExportingId(item.cascadeId);
    setRecoveryError("");
    try {
      if (props.onExportConversation) {
        await props.onExportConversation(item.cascadeId);
        showBanner("success", `已触发会话 ${item.cascadeId.slice(0, 8)} 的 Markdown 导出。`);
        return;
      }
      const md = await invoke<string>("export_conversation_markdown", {
        host: props.host,
        cascadeId: item.cascadeId,
        includeTools: true,
      });
      triggerMarkdownDownload(`conversation-${item.cascadeId.slice(0, 12)}.md`, md);
      showBanner("success", `已导出会话 ${item.cascadeId.slice(0, 8)} 为 Markdown 文件。`);
    } catch (err) {
      setRecoveryError(`导出 Markdown 失败：${String(err)}`);
    } finally {
      setExportingId(null);
    }
  }

  async function loadMemory(force = false, silent = false) {
    const host = props.host;
    if (!host || !props.online) return;
    if (!force && memoryLoadedHost === host && memoryInfo()) return;
    if (!silent) setMemoryLoading(true);
    setMemoryError("");
    try {
      const info = await invoke<LsMemoryInfo>("get_ls_memory_usage", { host });
      // A slower reply for a previously selected host must not replace this host's data.
      if (props.host !== host) return;
      memoryLoadedHost = host;
      setMemoryInfo(info);
    } catch (err) {
      setMemoryError(`采集 LS 内存占用失败：${String(err)}`);
    } finally {
      if (!silent) setMemoryLoading(false);
    }
  }

  const remainingCooldownMs = createMemo(() => Math.max(0, cooldownUntilMs() - nowMs()));

  async function handleSmoothRestart(forceRestart = false) {
    const host = props.host;
    if (!host || !props.online) return;

    const streams = props.activeStreams ?? 0;
    if (!forceRestart && streams > 0) {
      const proceedForce = await askConfirm({
        title: "检测到活跃流式任务",
        message: `当前有 ${streams} 个正在生成中的对话。建议等待对话完成后再平滑重启；如果语言服务器已卡死，仍可选择强制重启。`,
        confirmLabel: "强制平滑重启",
        cancelLabel: "先等等",
        tone: "warn",
      });
      if (!proceedForce) return;
      forceRestart = true;
    } else if (!forceRestart) {
      const ok = await askConfirm({
        title: "平滑重启语言服务器（深度回血）",
        message:
          "将安全重启当前主机的 language_server 进程以释放长时运行累积的内存占用，重启完成后自动恢复连接。确定继续吗？",
        confirmLabel: "立即重启",
        tone: "default",
      });
      if (!ok) return;
    }

    setRestarting(true);
    setMemoryError("");
    try {
      await invoke("restart_ls_smoothly", { host, force: forceRestart });
      const nextCooldown = Date.now() + SMOOTH_RESTART_COOLDOWN_MS;
      setCooldownUntilMs(nextCooldown);
      setNowMs(Date.now());
      showBanner("success", "语言服务器已完成平滑重启，正在刷新最新内存占用数据。");
      props.onLsRestarted?.(host);
      window.setTimeout(() => {
        void loadMemory(true);
      }, 1000);
    } catch (err) {
      const msg = String(err);
      setMemoryError(`平滑重启未执行：${msg}`);
    } finally {
      setRestarting(false);
    }
  }

  async function loadLogs(force = false, customLineCount?: number) {
    const lines = customLineCount ?? logLines();
    if (!force && logLoadedOnce && customLineCount === undefined) return;
    setLogLoading(true);
    setLogError("");
    try {
      const text = await invoke<string>("read_app_log_tail", { lines });
      logLoadedOnce = true;
      setLogText(text);
    } catch (err) {
      setLogError(`读取运行日志失败：${String(err)}`);
    } finally {
      setLogLoading(false);
    }
  }

  async function copyFullDiagnosticReport() {
    setCopyingReport(true);
    try {
      let mem = memoryInfo();
      if (!mem && props.online && props.host) {
        try {
          mem = await invoke<LsMemoryInfo>("get_ls_memory_usage", { host: props.host });
          setMemoryInfo(mem);
        } catch {
          // Best-effort memory snapshot for diagnostic report
        }
      }
      let tail = logText();
      if (!tail) {
        try {
          tail = await invoke<string>("read_app_log_tail", { lines: 200 });
          setLogText(tail);
          logLoadedOnce = true;
        } catch {
          tail = "(未能读取到日志文件)";
        }
      }

      const inv = inventory();
      const sections: string[] = [
        "=== Antigravity Desktop 综合诊断报告 ===",
        `生成时间：${new Date().toISOString()}`,
        `目标主机：${props.hostLabel || props.host || "未选择"} (${props.host || "none"})`,
        `连接状态：${props.online ? "在线" : "离线"}`,
        `LS 版本：${mem?.version || "未知"}`,
        `LS 进程：${mem ? `${mem.processName} (PID ${mem.pid ?? "未知"})` : "未采集"}`,
        `LS 内存 RSS：${mem ? `${formatBytes(mem.rssBytes)} (${Math.round(mem.rssBytes / (1024 * 1024))} MB)` : "未采集"}`,
      ];

      if (inv) {
        const enabledMcp = inv.mcpServers.filter((m) => m.enabled).length;
        sections.push(
          `自定义扩展：MCP ${enabledMcp}/${inv.mcpServers.length} 启用 | Skills ${inv.skills.length} | Rules ${inv.rules.length} | Workflows ${inv.workflows.length} | 插件 ${inv.plugins.length}`,
        );
      }

      sections.push("", `--- 最近运行日志 (${logLines()} 行) ---`, tail || "(日志为空)");
      await copyText("diag-report", sections.join("\n"));
      showBanner("success", "已复制完整诊断报告（含主机信息、LS 版本、内存占用与最近日志）到剪贴板。");
    } finally {
      setCopyingReport(false);
    }
  }

  // Filtered customizations
  const filteredCustomizations = createMemo(() => {
    const inv = inventory();
    if (!inv) {
      return { mcpServers: [], skills: [], rules: [], workflows: [], plugins: [] };
    }
    const q = customSearch().trim().toLowerCase();
    const matchText = (...parts: string[]) =>
      !q || parts.some((p) => p.toLowerCase().includes(q));

    return {
      mcpServers: inv.mcpServers.filter((m) =>
        matchText(m.name, m.command, m.args.join(" "), m.sourcePath, m.statusNote),
      ),
      skills: inv.skills.filter((s) => matchText(s.name, s.description, s.path)),
      rules: inv.rules.filter((r) => matchText(r.name, r.description, r.path)),
      workflows: inv.workflows.filter((w) => matchText(w.name, w.description, w.path)),
      plugins: inv.plugins.filter((p) => matchText(p.name, p.description, p.path)),
    };
  });

  const customCounts = createMemo(() => {
    const inv = inventory();
    if (!inv) return { all: 0, mcp: 0, skills: 0, rules: 0, workflows: 0, plugins: 0 };
    const mcp = inv.mcpServers.length;
    const skills = inv.skills.length;
    const rules = inv.rules.length;
    const workflows = inv.workflows.length;
    const plugins = inv.plugins.length;
    return {
      all: mcp + skills + rules + workflows + plugins,
      mcp,
      skills,
      rules,
      workflows,
      plugins,
    };
  });

  // Filtered log lines
  const parsedLogLines = createMemo(() => {
    const raw = logText();
    if (!raw) return [];
    return raw.split(/\r?\n/).map((text, idx) => ({
      lineNo: idx + 1,
      text,
      level: classifyLogLine(text),
    }));
  });

  const filteredLogLines = createMemo(() => {
    const q = logSearch().trim().toLowerCase();
    const lvl = logLevel();
    return parsedLogLines().filter((entry) => {
      if (lvl !== "all" && entry.level !== lvl) return false;
      if (q && !entry.text.toLowerCase().includes(q)) return false;
      return true;
    });
  });

  function handleRefreshCurrentTab() {
    setNotice(null);
    const tab = activeTab();
    if (tab === "customizations") void loadCustomizations(true);
    else if (tab === "recovery") void scanOrphans(true);
    else if (tab === "memory") void loadMemory(true);
    else void loadLogs(true);
  }

  const currentTabBusy = () => {
    const tab = activeTab();
    if (tab === "customizations") return customLoading();
    if (tab === "recovery") return recoveryLoading();
    if (tab === "memory") return memoryLoading();
    return logLoading();
  };

  function renderCustomItemSection(
    title: string,
    items: CustomItem[],
    kindBadge: string,
  ) {
    return (
      <Show when={items.length > 0}>
        <div class="diag-group">
          <div class="diag-group-head">
            <h4>{title}</h4>
            <span class="diag-count-pill">{items.length}</span>
          </div>
          <div class="diag-item-list">
            <For each={items}>
              {(item) => (
                <div class="diag-item-card" classList={{ disabled: !item.enabled }}>
                  <div class="diag-item-top">
                    <div class="diag-item-title-row">
                      <strong>{item.name}</strong>
                      <span class="diag-kind-tag">{item.kind || kindBadge}</span>
                      <span class={`diag-status-pill ${item.enabled ? "ok" : "muted"}`}>
                        {item.enabled ? "已启用" : "已停用"}
                      </span>
                    </div>
                    <button
                      type="button"
                      class="icon"
                      title="复制路径"
                      aria-label={`复制 ${item.name} 路径`}
                      onClick={() => void copyText(`path:${item.path}`, item.path)}
                    >
                      <Show when={copiedId() === `path:${item.path}`} fallback={<Copy size={12} />}>
                        <Check size={12} />
                      </Show>
                    </button>
                  </div>
                  <Show when={item.description}>
                    <p class="diag-item-desc">{item.description}</p>
                  </Show>
                  <code class="diag-item-path" title={item.path}>
                    {item.path}
                  </code>
                </div>
              )}
            </For>
          </div>
        </div>
      </Show>
    );
  }

  const panelContent = () => (
    <div class="diag-panel" classList={{ "is-modal-surface": isModal() }}>
      <header class="diag-header">
        <div class="diag-header-title">
          <Stethoscope size={15} />
          <strong>诊断与扩展中心</strong>
          <Show when={props.hostLabel || props.host}>
            <span class="diag-host-chip">{props.hostLabel || props.host}</span>
          </Show>
        </div>
        <div class="diag-header-actions">
          <button
            type="button"
            class="icon"
            title="刷新当前页签"
            aria-label="刷新当前页签"
            disabled={currentTabBusy()}
            onClick={handleRefreshCurrentTab}
          >
            <RefreshCw size={13} classList={{ spin: currentTabBusy() }} />
          </button>
          <Show when={props.onClose}>
            <button
              type="button"
              class="icon"
              title="关闭诊断中心"
              aria-label="关闭诊断中心"
              onClick={() => props.onClose?.()}
            >
              <X size={14} />
            </button>
          </Show>
        </div>
      </header>

      <nav class="diag-tabs" role="tablist" aria-label="诊断中心功能分类">
        {(
          [
            { id: "customizations", label: "自定义与扩展", icon: Puzzle },
            { id: "recovery", label: "孤立会话找回", icon: ArchiveRestore },
            { id: "memory", label: "LS 内存守护", icon: Cpu },
            { id: "logs", label: "运行日志", icon: ScrollText },
          ] as const
        ).map((tab) => {
          const Icon = tab.icon;
          return (
            <button
              type="button"
              role="tab"
              aria-selected={activeTab() === tab.id}
              class="diag-tab-btn"
              classList={{ active: activeTab() === tab.id }}
              onClick={() => {
                setNotice(null);
                setActiveTab(tab.id);
              }}
            >
              <Icon size={13} />
              <span>{tab.label}</span>
            </button>
          );
        })}
      </nav>

      <Show when={notice()}>
        {(item) => (
          <div class={`diag-banner ${item().kind}`} role="status">
            <span>{item().text}</span>
            <button
              type="button"
              class="icon"
              aria-label="关闭提示"
              onClick={() => setNotice(null)}
            >
              <X size={12} />
            </button>
          </div>
        )}
      </Show>

      <div class="diag-body">
        <Switch>
          {/* TAB 1: 自定义与扩展 */}
          <Match when={activeTab() === "customizations"}>
            <div class="diag-tab-content">
              <div class="diag-toolbar">
                <div class="diag-search-box">
                  <Search size={13} />
                  <input
                    type="text"
                    placeholder="搜索 MCP、Skills、Rules、Workflows 或插件…"
                    value={customSearch()}
                    onInput={(e) => setCustomSearch(e.currentTarget.value)}
                  />
                  <Show when={customSearch()}>
                    <button
                      type="button"
                      class="icon"
                      aria-label="清空搜索"
                      onClick={() => setCustomSearch("")}
                    >
                      <X size={12} />
                    </button>
                  </Show>
                </div>
              </div>

              <div class="diag-filter-pills" role="group" aria-label="按扩展类型筛选">
                {(
                  [
                    { id: "all", label: "全部", count: customCounts().all },
                    { id: "mcp", label: "MCP", count: customCounts().mcp },
                    { id: "skills", label: "Skills", count: customCounts().skills },
                    { id: "rules", label: "Rules", count: customCounts().rules },
                    { id: "workflows", label: "Workflows", count: customCounts().workflows },
                    { id: "plugins", label: "LS 插件", count: customCounts().plugins },
                  ] as const
                ).map((pill) => (
                  <button
                    type="button"
                    class="diag-filter-pill"
                    classList={{ active: customFilter() === pill.id }}
                    onClick={() => setCustomFilter(pill.id)}
                  >
                    <span>{pill.label}</span>
                    <span class="diag-pill-num">{pill.count}</span>
                  </button>
                ))}
              </div>

              <Show when={customError()}>
                <div class="diag-error" role="alert">
                  <AlertCircle size={14} />
                  <span>{customError()}</span>
                </div>
              </Show>

              <Show
                when={!customLoading() || inventory()}
                fallback={
                  <div class="diag-loading">
                    <span class="spinner" />
                    <span>正在扫描主机上的 MCP、规则、技能与插件…</span>
                  </div>
                }
              >
                <Show
                  when={inventory()}
                  fallback={
                    <div class="diag-empty">
                      <Puzzle size={22} />
                      <p>{props.host ? "尚未读取到自定义扩展数据，请点击刷新重试。" : "请先选择目标主机。"}</p>
                    </div>
                  }
                >
                  {(_inv) => {
                    const fc = filteredCustomizations;
                    const showMcp = () => customFilter() === "all" || customFilter() === "mcp";
                    const showSkills = () => customFilter() === "all" || customFilter() === "skills";
                    const showRules = () => customFilter() === "all" || customFilter() === "rules";
                    const showWorkflows = () => customFilter() === "all" || customFilter() === "workflows";
                    const showPlugins = () => customFilter() === "all" || customFilter() === "plugins";
                    const visibleCount = () =>
                      (showMcp() ? fc().mcpServers.length : 0) +
                      (showSkills() ? fc().skills.length : 0) +
                      (showRules() ? fc().rules.length : 0) +
                      (showWorkflows() ? fc().workflows.length : 0) +
                      (showPlugins() ? fc().plugins.length : 0);

                    return (
                      <Show
                        when={visibleCount() > 0}
                        fallback={
                          <div class="diag-empty">
                            <Sparkles size={20} />
                            <p>
                              {customSearch().trim()
                                ? "没有与当前关键词匹配的扩展或配置项。"
                                : "当前主机尚未检测到已安装的 MCP、Skills、Rules、Workflows 或 LS 插件。"}
                            </p>
                          </div>
                        }
                      >
                        {/* MCP Servers */}
                        <Show when={showMcp() && fc().mcpServers.length > 0}>
                          <div class="diag-group">
                            <div class="diag-group-head">
                              <div class="diag-group-title">
                                <Server size={13} />
                                <h4>MCP 服务器</h4>
                              </div>
                              <span class="diag-count-pill">{fc().mcpServers.length}</span>
                            </div>
                            <div class="diag-item-list">
                              <For each={fc().mcpServers}>
                                {(srv) => {
                                  const busy = () => togglingMcp() === srv.name;
                                  const cmdLine = () =>
                                    [srv.command, ...srv.args].filter(Boolean).join(" ");
                                  return (
                                    <div
                                      class="diag-item-card"
                                      classList={{ disabled: !srv.enabled }}
                                    >
                                      <div class="diag-item-top">
                                        <div class="diag-item-title-row">
                                          <strong>{srv.name}</strong>
                                          <span
                                            class={`diag-status-pill ${srv.enabled ? "ok" : "muted"}`}
                                          >
                                            {srv.enabled ? "已启用" : "已停用"}
                                          </span>
                                          <Show when={srv.statusNote}>
                                            <span class="diag-note-tag">{srv.statusNote}</span>
                                          </Show>
                                        </div>
                                        <label
                                          class="diag-switch"
                                          aria-label={`切换 MCP 服务器 ${srv.name}`}
                                        >
                                          <input
                                            type="checkbox"
                                            checked={srv.enabled}
                                            disabled={busy()}
                                            onChange={(e) =>
                                              void handleToggleMcp(srv, e.currentTarget.checked)
                                            }
                                          />
                                          <span class="diag-switch-slider" />
                                        </label>
                                      </div>
                                      <Show when={cmdLine()}>
                                        <code class="diag-cmd-preview" title={cmdLine()}>
                                          {cmdLine()}
                                        </code>
                                      </Show>
                                      <div class="diag-item-foot">
                                        <code class="diag-item-path" title={srv.sourcePath}>
                                          {srv.sourcePath}
                                        </code>
                                        <button
                                          type="button"
                                          class="icon"
                                          title="复制配置文件路径"
                                          aria-label="复制配置文件路径"
                                          onClick={() =>
                                            void copyText(`mcp:${srv.sourcePath}`, srv.sourcePath)
                                          }
                                        >
                                          <Show
                                            when={copiedId() === `mcp:${srv.sourcePath}`}
                                            fallback={<Copy size={11} />}
                                          >
                                            <Check size={11} />
                                          </Show>
                                        </button>
                                      </div>
                                    </div>
                                  );
                                }}
                              </For>
                            </div>
                          </div>
                        </Show>

                        {/* LS Plugins (e.g. agy-fast) */}
                        <Show when={showPlugins()}>
                          {renderCustomItemSection("LS 插件", fc().plugins, "plugin")}
                        </Show>

                        {/* Skills */}
                        <Show when={showSkills()}>
                          {renderCustomItemSection("Skills 技能", fc().skills, "skill")}
                        </Show>

                        {/* Rules */}
                        <Show when={showRules()}>
                          {renderCustomItemSection("Rules 规则", fc().rules, "rule")}
                        </Show>

                        {/* Workflows */}
                        <Show when={showWorkflows()}>
                          {renderCustomItemSection("Workflows 工作流", fc().workflows, "workflow")}
                        </Show>
                      </Show>
                    );
                  }}
                </Show>
              </Show>
            </div>
          </Match>

          {/* TAB 2: 孤立会话找回 */}
          <Match when={activeTab() === "recovery"}>
            <div class="diag-tab-content">
              <div class="diag-action-card">
                <div class="diag-action-card-info">
                  <strong>磁盘孤立会话与索引快照</strong>
                  <p>
                    扫描磁盘中残留但未在侧边栏显示的孤立会话（已自动排除 Subagent / Swarm 子会话与已归档会话），支持一键恢复打开或导出 Markdown，同时可生成每日索引快照防丢失。
                  </p>
                </div>
                <div class="diag-action-card-btns">
                  <button
                    type="button"
                    class="secondary compact"
                    disabled={recoveryLoading() || !props.host}
                    onClick={() => void scanOrphans(true)}
                  >
                    <RefreshCw size={12} classList={{ spin: recoveryLoading() }} />
                    重新扫描
                  </button>
                  <button
                    type="button"
                    class="primary compact"
                    disabled={snapshotting() || !props.host}
                    onClick={() => void createIndexSnapshot()}
                  >
                    <Camera size={12} />
                    {snapshotting() ? "生成中…" : "立即生成索引快照"}
                  </button>
                </div>
              </div>

              <Show when={lastSnapshot()}>
                {(snap) => (
                  <div class="diag-snapshot-ok">
                    <CheckCircle2 size={14} />
                    <div class="diag-snapshot-info">
                      <strong>索引快照已保存（共 {snap().count} 条记录）</strong>
                      <code title={snap().snapshotPath}>{snap().snapshotPath}</code>
                    </div>
                    <button
                      type="button"
                      class="icon"
                      title="复制快照路径"
                      aria-label="复制快照路径"
                      onClick={() => void copyText("snap", snap().snapshotPath)}
                    >
                      <Show when={copiedId() === "snap"} fallback={<Copy size={12} />}>
                        <Check size={12} />
                      </Show>
                    </button>
                  </div>
                )}
              </Show>

              <Show when={recoveryError()}>
                <div class="diag-error" role="alert">
                  <AlertCircle size={14} />
                  <span>{recoveryError()}</span>
                </div>
              </Show>

              <Show
                when={!recoveryLoading() || orphansLoaded()}
                fallback={
                  <div class="diag-loading">
                    <span class="spinner" />
                    <span>正在扫描主机磁盘上的孤立会话文件…</span>
                  </div>
                }
              >
                <Show
                  when={orphans().length > 0}
                  fallback={
                    <div class="diag-empty">
                      <ShieldCheck size={22} />
                      <p>未发现孤立会话，磁盘会话文件与侧边栏索引保持一致。</p>
                    </div>
                  }
                >
                  <div class="diag-group">
                    <div class="diag-group-head">
                      <h4>检测到的孤立会话</h4>
                      <span class="diag-count-pill">{orphans().length} 个</span>
                    </div>
                    <div class="diag-item-list">
                      <For each={orphans()}>
                        {(item) => (
                          <div class="diag-item-card">
                            <div class="diag-item-top">
                              <div class="diag-item-title-row">
                                <FileCode2 size={13} />
                                <code class="diag-cascade-id" title={item.cascadeId}>
                                  {item.cascadeId}
                                </code>
                                <button
                                  type="button"
                                  class="icon"
                                  title="复制会话 ID"
                                  aria-label="复制会话 ID"
                                  onClick={() => void copyText(`id:${item.cascadeId}`, item.cascadeId)}
                                >
                                  <Show
                                    when={copiedId() === `id:${item.cascadeId}`}
                                    fallback={<Copy size={11} />}
                                  >
                                    <Check size={11} />
                                  </Show>
                                </button>
                              </div>
                              <span class="diag-size-pill">{formatBytes(item.sizeBytes)}</span>
                            </div>

                            <div class="diag-meta-row">
                              <span class="diag-meta-chip">
                                <Clock size={11} />
                                修改于 {formatModifiedTime(item.modifiedAt)}
                              </span>
                            </div>

                            <code class="diag-item-path" title={item.path}>
                              {item.path}
                            </code>

                            <div class="diag-orphan-actions">
                              <button
                                type="button"
                                class="primary compact"
                                disabled={!props.onOpenConversation}
                                title={
                                  props.onOpenConversation
                                    ? "在主对话区打开此会话"
                                    : "当前视图未挂载直接打开回调"
                                }
                                onClick={() => props.onOpenConversation?.(item.cascadeId)}
                              >
                                <ExternalLink size={12} />
                                打开会话
                              </button>
                              <button
                                type="button"
                                class="secondary compact"
                                disabled={exportingId() === item.cascadeId}
                                onClick={() => void handleExportOrphan(item)}
                              >
                                <Download size={12} />
                                {exportingId() === item.cascadeId ? "导出中…" : "导出 Markdown"}
                              </button>
                            </div>
                          </div>
                        )}
                      </For>
                    </div>
                  </div>
                </Show>
              </Show>
            </div>
          </Match>

          {/* TAB 3: LS 内存守护 */}
          <Match when={activeTab() === "memory"}>
            <div class="diag-tab-content">
              <Show
                when={props.online}
                fallback={
                  <div class="diag-empty">
                    <Cpu size={24} />
                    <p>当前客户端未连接，连接语言服务器后即可监控实时内存占用并支持一键平滑重启回血。</p>
                    <Show when={props.onConnect && props.host}>
                      <button
                        type="button"
                        class="primary compact"
                        onClick={() => props.onConnect?.()}
                      >
                        <Plug size={13} />
                        立即连接
                      </button>
                    </Show>
                  </div>
                }
              >
                <Show when={memoryError()}>
                  <div class="diag-error" role="alert">
                    <AlertCircle size={14} />
                    <span>{memoryError()}</span>
                  </div>
                </Show>

                <Show
                  when={memoryInfo()}
                  fallback={
                    <div class="diag-loading">
                      <Show
                        when={memoryLoading()}
                        fallback={<span>点击右上角刷新按钮采集当前 LS 内存数据。</span>}
                      >
                        <span class="spinner" />
                        <span>正在读取语言服务器进程与常驻内存 (RSS)…</span>
                      </Show>
                    </div>
                  }
                >
                  {(info) => {
                    const status = () => memoryTone(info().rssBytes);
                    const pct = () =>
                      Math.max(
                        4,
                        Math.min(100, Math.round((info().rssBytes / MEMORY_GAUGE_MAX_BYTES) * 100)),
                      );
                    const mbVal = () => Math.round(info().rssBytes / (1024 * 1024));
                    return (
                      <>
                        <div class="diag-mem-hero">
                          <div class="diag-mem-hero-top">
                            <span class="diag-mem-label">
                              <Activity size={13} />
                              语言服务器常驻内存 (RSS)
                            </span>
                            <span class={`diag-status-pill ${status().tone}`}>
                              {status().label}
                            </span>
                          </div>
                          <div class="diag-mem-value-row">
                            <strong class={`diag-mem-big tone-${status().tone}`}>
                              {formatBytes(info().rssBytes)}
                            </strong>
                            <span class="diag-mem-mb">({mbVal()} MB)</span>
                          </div>
                          <div class="diag-mem-bar-track">
                            <div
                              class={`diag-mem-bar-fill tone-${status().tone}`}
                              style={{ width: `${pct()}%` }}
                            />
                          </div>
                          <div class="diag-mem-scale">
                            <span>0</span>
                            <span>1.5 GB 警戒</span>
                            <span>3.0 GB 高占用</span>
                            <span>4.0 GB+</span>
                          </div>
                        </div>

                        <div class="diag-mem-grid">
                          <div class="diag-mem-stat">
                            <span>进程 PID</span>
                            <code>{info().pid ?? "未知"}</code>
                          </div>
                          <div class="diag-mem-stat">
                            <span>LS 版本</span>
                            <code>{info().version || "未知"}</code>
                          </div>
                          <div class="diag-mem-stat">
                            <span>进程名</span>
                            <code title={info().processName}>
                              {info().processName || "language_server"}
                            </code>
                          </div>
                          <div class="diag-mem-stat">
                            <span>采样时间</span>
                            <code>{formatTimestampMs(info().sampledAtMs)}</code>
                          </div>
                        </div>
                      </>
                    );
                  }}
                </Show>

                <div class="diag-action-card">
                  <div class="diag-action-card-info">
                    <div class="diag-restart-head">
                      <strong>平滑重启 LS（深度回血）</strong>
                      <span
                        class={`diag-status-pill ${(props.activeStreams ?? 0) === 0 ? "ok" : "warn"}`}
                      >
                        {(props.activeStreams ?? 0) === 0
                          ? "空闲状态"
                          : `${props.activeStreams} 个活跃流`}
                      </span>
                    </div>
                    <p>
                      长时多轮对话后若语言服务器内存膨胀或响应变慢，可在空闲时平滑重启以释放内存（内置 10 分钟保护冷却期）。
                    </p>
                  </div>

                  <Show when={remainingCooldownMs() > 0}>
                    <div class="diag-cooldown-bar">
                      <Clock size={12} />
                      <span>
                        平滑重启保护冷却中，剩余 {formatCooldown(remainingCooldownMs())}
                      </span>
                    </div>
                  </Show>

                  <div class="diag-memory-footer">
                    <label class="diag-inline-check">
                      <input
                        type="checkbox"
                        checked={autoPollMemory()}
                        onChange={(e) => setAutoPollMemory(e.currentTarget.checked)}
                      />
                      <span>每 5 秒自动采样</span>
                    </label>

                    <div class="diag-action-card-btns">
                      <Show when={remainingCooldownMs() > 0}>
                        <button
                          type="button"
                          class="secondary compact"
                          disabled={restarting()}
                          onClick={() => void handleSmoothRestart(true)}
                        >
                          跳过冷却强制重启
                        </button>
                      </Show>
                      <button
                        type="button"
                        class="primary compact"
                        disabled={restarting() || remainingCooldownMs() > 0}
                        onClick={() => void handleSmoothRestart(false)}
                      >
                        <RotateCcw size={12} classList={{ spin: restarting() }} />
                        {restarting() ? "正在重启 LS…" : "平滑重启 LS（深度回血）"}
                      </button>
                    </div>
                  </div>
                </div>
              </Show>
            </div>
          </Match>

          {/* TAB 4: 运行日志 */}
          <Match when={activeTab() === "logs"}>
            <div class="diag-tab-content diag-logs-content">
              <div class="diag-toolbar">
                <div class="diag-search-box">
                  <Search size={13} />
                  <input
                    type="text"
                    placeholder="过滤日志关键词（例如 timeout / rpc / error）…"
                    value={logSearch()}
                    onInput={(e) => setLogSearch(e.currentTarget.value)}
                  />
                  <Show when={logSearch()}>
                    <button
                      type="button"
                      class="icon"
                      aria-label="清空日志搜索"
                      onClick={() => setLogSearch("")}
                    >
                      <X size={12} />
                    </button>
                  </Show>
                </div>
                <button
                  type="button"
                  class="primary compact"
                  disabled={copyingReport()}
                  onClick={() => void copyFullDiagnosticReport()}
                >
                  <Show
                    when={copiedId() === "diag-report"}
                    fallback={
                      <>
                        <Copy size={12} />
                        {copyingReport() ? "汇总中…" : "一键复制诊断报告"}
                      </>
                    }
                  >
                    <Check size={12} />
                    已复制诊断报告
                  </Show>
                </button>
              </div>

              <div class="diag-log-controls">
                <div class="diag-filter-pills" role="group" aria-label="按日志级别筛选">
                  {(
                    [
                      { id: "all", label: "全部" },
                      { id: "error", label: "ERROR" },
                      { id: "warn", label: "WARN" },
                      { id: "info", label: "INFO" },
                    ] as const
                  ).map((item) => (
                    <button
                      type="button"
                      class="diag-filter-pill"
                      classList={{ active: logLevel() === item.id }}
                      onClick={() => setLogLevel(item.id)}
                    >
                      {item.label}
                    </button>
                  ))}
                </div>

                <div class="diag-log-tail-select">
                  <span class="diag-log-count">
                    匹配 {filteredLogLines().length} / {parsedLogLines().length} 行
                  </span>
                  <div class="diag-line-btns" role="group" aria-label="日志行数">
                    {[100, 200, 500].map((n) => (
                      <button
                        type="button"
                        class="diag-line-btn"
                        classList={{ active: logLines() === n }}
                        onClick={() => {
                          setLogLines(n);
                          void loadLogs(true, n);
                        }}
                      >
                        {n} 行
                      </button>
                    ))}
                  </div>
                </div>
              </div>

              <Show when={logError()}>
                <div class="diag-error" role="alert">
                  <AlertCircle size={14} />
                  <span>{logError()}</span>
                </div>
              </Show>

              <Show
                when={!logLoading() || logText()}
                fallback={
                  <div class="diag-loading">
                    <span class="spinner" />
                    <span>正在读取应用运行日志…</span>
                  </div>
                }
              >
                <Show
                  when={filteredLogLines().length > 0}
                  fallback={
                    <div class="diag-empty">
                      <FileText size={20} />
                      <p>
                        {logText()
                          ? "当前搜索或级别筛选下没有匹配的日志行。"
                          : "当前暂无可显示的运行日志记录。"}
                      </p>
                    </div>
                  }
                >
                  <div class="diag-log-viewer" role="log" aria-label="应用运行日志">
                    <For each={filteredLogLines()}>
                      {(line) => (
                        <div class={`diag-log-line level-${line.level}`}>
                          <span class="diag-log-lineno">{line.lineNo}</span>
                          <span class="diag-log-text">{line.text || " "}</span>
                        </div>
                      )}
                    </For>
                  </div>
                </Show>
              </Show>
            </div>
          </Match>
        </Switch>
      </div>
    </div>
  );

  return (
    <Show when={isVisible()}>
      <Show
        when={isModal()}
        fallback={panelContent()}
      >
        <div
          class="diag-modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label="诊断与扩展中心"
          onClick={(e) => {
            if (e.target === e.currentTarget) props.onClose?.();
          }}
        >
          <div class="diag-modal-frame">{panelContent()}</div>
        </div>
      </Show>
    </Show>
  );
}
