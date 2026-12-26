import { invoke } from "../lib/backend";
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
  Trash2,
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
import { commonText, diagnosticsPanelText as zh } from "../locales/zh-CN";
import { isCompositionKey } from "../lib/composerKeyboard";
import {
  captureOverlayTrigger,
  isTopmostModal,
  restoreOverlayFocus,
  trapOverlayTab,
  type FocusTarget,
} from "../lib/overlayFocus";
import { copyText } from "../lib/clipboard";
import {
  applyLsPluginToggle,
  applyLsPluginUninstall,
  buildLsPluginUninstallConfirm,
  canToggleLsPlugin,
  canUninstallLsPlugin,
  formatLsPluginToggleNotice,
  formatLsPluginUninstallNotice,
  formatLsPluginVersion,
  matchesLsPluginSearch,
  resolveLsPluginId,
  type CustomItem,
  type LsPluginActionResult,
} from "../lib/lsPlugins";
import { Badge, ICON_SIZE, IconButton } from "./ui";

export type { CustomItem, LsPluginActionResult };

export type DiagnosticsTab = "customizations" | "recovery" | "memory" | "logs";

export type McpServerItem = {
  name: string;
  command: string;
  args: string[];
  enabled: boolean;
  sourcePath: string;
  statusNote: string;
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
  embeddedInSettings?: boolean;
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
  if (!raw) return zh.formatModifiedTime;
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
  return zh.formatCooldown(m, String(s).padStart(2, "0"));
}

function memoryTone(rssBytes: number): { tone: "ok" | "warn" | "danger"; label: string } {
  if (rssBytes >= MEMORY_DANGER_BYTES) return { tone: "danger", label: zh.memoryToneLabel };
  if (rssBytes >= MEMORY_WARN_BYTES) return { tone: "warn", label: zh.memoryToneLabel2 };
  return { tone: "ok", label: zh.memoryToneLabel3 };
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
  const isSettingsEmbedded = () => Boolean(props.embeddedInSettings);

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
  const [togglingPlugin, setTogglingPlugin] = createSignal<string | null>(null);
  const [uninstallingPlugin, setUninstallingPlugin] = createSignal<string | null>(null);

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

  // Silently re-fetch customizations when LS transitions from offline -> online
  // so online-only builtin plugins appear without manual refresh.
  let prevOnline = props.online;
  let prevOnlineHost = props.host;
  createEffect(() => {
    const host = props.host;
    const online = props.online;
    if (host !== prevOnlineHost) {
      prevOnlineHost = host;
      prevOnline = online;
      return;
    }
    const becameOnline = !prevOnline && online;
    prevOnline = online;
    if (becameOnline && activeTab() === "customizations" && host && customLoadedHost === host) {
      void loadCustomizations(true, true);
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

  async function copyWithFeedback(id: string, text: string) {
    if (!(await copyText(text))) {
      showBanner("error", zh.copyText);
      return;
    }
    setCopiedId(id);
    window.setTimeout(() => {
      if (copiedId() === id) setCopiedId(null);
    }, 1600);
  }

  async function loadCustomizations(force = false, silent = false) {
    const host = props.host;
    if (!host) return;
    if (!force && customLoadedHost === host && inventory()) return;
    if (!silent) {
      setCustomLoading(true);
      setCustomError("");
    }
    try {
      const data = await invoke<CustomizationInventory>("list_customizations", { host });
      // A slower reply for a previously selected host must not replace this host's data.
      if (props.host !== host) return;
      customLoadedHost = host;
      setInventory(data);
      if (silent) setCustomError("");
    } catch (err) {
      if (!silent) {
        setCustomError(zh.loadCustomizations(String(err)));
      }
    } finally {
      if (!silent) setCustomLoading(false);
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
        zh.handleToggleMcp4(nextEnabled ? commonText.enable : commonText.disable, server.name),
      );
    } catch (err) {
      setCustomError(zh.handleToggleMcp3(server.name, String(err)));
    } finally {
      setTogglingMcp(null);
    }
  }

  async function handleToggleLsPlugin(
    item: CustomItem,
    nextEnabled: boolean,
    inputEl?: HTMLInputElement,
  ) {
    const host = props.host;
    if (!host) {
      if (inputEl) inputEl.checked = item.enabled;
      return;
    }
    const guard = canToggleLsPlugin(item);
    if (!guard.allowed) {
      if (inputEl) inputEl.checked = item.enabled;
      if (guard.reason) showBanner("warn", guard.reason);
      return;
    }
    const pluginId = resolveLsPluginId(item);
    setTogglingPlugin(pluginId);
    setCustomError("");
    try {
      const result = await invoke<LsPluginActionResult>("toggle_ls_plugin", {
        host,
        pluginId,
        enabled: nextEnabled,
      });
      if (props.host === host) {
        setInventory((prev) => {
          if (!prev) return prev;
          return {
            ...prev,
            plugins: applyLsPluginToggle(prev.plugins, pluginId, nextEnabled),
          };
        });
      }
      showBanner("success", formatLsPluginToggleNotice(item, nextEnabled, result));
      void loadCustomizations(true, true);
    } catch (err) {
      if (inputEl) inputEl.checked = item.enabled;
      setCustomError(zh.lsPluginToggleFailed(item.name, String(err)));
    } finally {
      setTogglingPlugin(null);
    }
  }

  async function handleUninstallLsPlugin(item: CustomItem) {
    const host = props.host;
    if (!host) return;
    const guard = canUninstallLsPlugin(item);
    if (!guard.allowed) {
      if (guard.reason) showBanner("warn", guard.reason);
      return;
    }
    const ok = await askConfirm(buildLsPluginUninstallConfirm(item));
    if (!ok) return;

    const pluginId = resolveLsPluginId(item);
    setUninstallingPlugin(pluginId);
    setCustomError("");
    try {
      const result = await invoke<LsPluginActionResult>("uninstall_ls_plugin", {
        host,
        pluginId,
        path: item.path || null,
      });
      if (props.host === host) {
        setInventory((prev) => {
          if (!prev) return prev;
          return {
            ...prev,
            plugins: applyLsPluginUninstall(prev.plugins, pluginId),
          };
        });
      }
      showBanner("success", formatLsPluginUninstallNotice(item, result));
      void loadCustomizations(true, true);
    } catch (err) {
      setCustomError(zh.lsPluginUninstallFailed(item.name, String(err)));
    } finally {
      setUninstallingPlugin(null);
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
      setRecoveryError(zh.scanOrphans(String(err)));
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
        zh.createIndexSnapshot(result.count),
      );
    } catch (err) {
      setRecoveryError(zh.createIndexSnapshot2(String(err)));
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
        showBanner("success", zh.handleExportOrphan(item.cascadeId.slice(0, 8)));
        return;
      }
      const md = await invoke<string>("export_conversation_markdown", {
        host: props.host,
        cascadeId: item.cascadeId,
        includeTools: true,
      });
      triggerMarkdownDownload(`conversation-${item.cascadeId.slice(0, 12)}.md`, md);
      showBanner("success", zh.handleExportOrphan2(item.cascadeId.slice(0, 8)));
    } catch (err) {
      setRecoveryError(zh.handleExportOrphan3(String(err)));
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
      setMemoryError(zh.loadMemory(String(err)));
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
        title: zh.proceedForceTitle,
        message: zh.proceedForceMessage(streams),
        confirmLabel: zh.proceedForceConfirmLabel,
        cancelLabel: zh.proceedForceCancelLabel,
        tone: "warn",
      });
      if (!proceedForce) return;
      forceRestart = true;
    } else if (!forceRestart) {
      const ok = await askConfirm({
        title: zh.okTitle,
        message:
          zh.okMessage,
        confirmLabel: zh.okConfirmLabel,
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
      showBanner("success", zh.handleSmoothRestart);
      props.onLsRestarted?.(host);
      window.setTimeout(() => {
        void loadMemory(true);
      }, 1000);
    } catch (err) {
      const msg = String(err);
      setMemoryError(zh.handleSmoothRestart2(msg));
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
      setLogError(zh.loadLogs(String(err)));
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
          tail = zh.copyFullDiagnosticReport;
        }
      }

      const inv = inventory();
      const sections: string[] = [
        zh.sections,
        zh.sections2(new Date().toISOString()),
        zh.sections8(props.hostLabel || props.host || zh.sections3, props.host || "none"),
        zh.sections9(props.online ? zh.sections4 : zh.sections5),
        zh.sections10(mem?.version || commonText.unknown),
        zh.sections11(mem ? `${mem.processName} (PID ${mem.pid ?? commonText.unknown})` : zh.sections7),
        zh.sections12(mem ? `${formatBytes(mem.rssBytes)} (${Math.round(mem.rssBytes / (1024 * 1024))} MB)` : zh.sections7),
      ];

      if (inv) {
        const enabledMcp = inv.mcpServers.filter((m) => m.enabled).length;
        sections.push(
          zh.copyFullDiagnosticReport2(enabledMcp, inv.mcpServers.length, inv.skills.length, inv.rules.length, inv.workflows.length, inv.plugins.length),
        );
      }

      sections.push("", zh.copyFullDiagnosticReport3(logLines()), tail || zh.copyFullDiagnosticReport4);
      await copyWithFeedback("diag-report", sections.join("\n"));
      showBanner("success", zh.copyFullDiagnosticReport5);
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
      plugins: inv.plugins.filter((p) => matchesLsPluginSearch(p, q)),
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

  function renderLsPluginsSection(items: CustomItem[]) {
    return (
      <Show when={items.length > 0}>
        <div class="diag-group">
          <div class="diag-group-head">
            <div class="diag-group-title">
              <Puzzle size={ICON_SIZE.xs} />
              <h4>{zh.panelContentLabel6}</h4>
            </div>
            <span class="diag-count-pill">{items.length}</span>
          </div>
          <div class="diag-item-list">
            <For each={items}>
              {(item) => {
                const pluginId = () => resolveLsPluginId(item);
                const busy = () =>
                  togglingPlugin() === pluginId() || uninstallingPlugin() === pluginId();
                const toggleGuard = () => canToggleLsPlugin(item);
                const uninstallGuard = () => canUninstallLsPlugin(item);
                const switchDisabled = () => busy() || !toggleGuard().allowed;
                const versionLabel = () => formatLsPluginVersion(item.version);
                const showUninstallBtn = () => !item.isBuiltin && !item.isManaged;
                const uninstallActionLabel = () =>
                  item.isSymlink
                    ? zh.lsPluginUnlinkLabel(item.name)
                    : zh.lsPluginUninstallLabel(item.name);

                return (
                  <div class="diag-item-card" classList={{ disabled: !item.enabled }}>
                    <div class="diag-item-top">
                      <div class="diag-item-title-row">
                        <strong>{item.name}</strong>
                        <span class={`diag-status-pill ${item.enabled ? "ok" : "muted"}`}>
                          {item.enabled ? commonText.enabled : commonText.disabled}
                        </span>
                        <Show when={item.isBuiltin}>
                          <Badge tone="accent">{zh.lsPluginBadgeBuiltin}</Badge>
                        </Show>
                        <Show when={item.isManaged}>
                          <Badge tone="accent">{zh.lsPluginBadgeManaged}</Badge>
                        </Show>
                        <Show when={item.isSymlink}>
                          <Badge tone="muted">{zh.lsPluginBadgeSymlink}</Badge>
                        </Show>
                        <Show when={versionLabel()}>
                          {(ver) => <Badge tone="muted">{ver()}</Badge>}
                        </Show>
                        <Show when={item.forceDisabled}>
                          <Badge tone="warn">{zh.lsPluginBadgeForceDisabled}</Badge>
                        </Show>
                      </div>
                      <div class="diag-plugin-actions">
                        <Show when={showUninstallBtn()}>
                          <IconButton
                            size="sm"
                            variant="danger"
                            label={uninstallActionLabel()}
                            title={uninstallGuard().reason || uninstallActionLabel()}
                            disabled={busy() || !uninstallGuard().allowed}
                            onClick={() => void handleUninstallLsPlugin(item)}
                          >
                            <Trash2 size={ICON_SIZE.sm} />
                          </IconButton>
                        </Show>
                        <label
                          class="diag-switch"
                          classList={{ disabled: switchDisabled() }}
                          title={
                            toggleGuard().reason ||
                            (item.enabled
                              ? zh.lsPluginDisableTitle(item.name)
                              : zh.lsPluginEnableTitle(item.name))
                          }
                          aria-label={zh.lsPluginToggleAriaLabel(item.name)}
                        >
                          <input
                            type="checkbox"
                            checked={item.enabled}
                            disabled={switchDisabled()}
                            onChange={(e) =>
                              void handleToggleLsPlugin(
                                item,
                                e.currentTarget.checked,
                                e.currentTarget,
                              )
                            }
                          />
                          <span class="diag-switch-slider" />
                        </label>
                      </div>
                    </div>
                    <Show when={item.description}>
                      <p class="diag-item-desc">{item.description}</p>
                    </Show>
                    <Show when={item.disabledReason}>
                      <p class="diag-plugin-reason">
                        {zh.lsPluginDisabledReasonPrefix}
                        {item.disabledReason}
                      </p>
                    </Show>
                    <Show when={item.path}>
                      <div class="diag-item-foot">
                        <code class="diag-item-path" title={item.path}>
                          {item.path}
                        </code>
                        <button
                          type="button"
                          class="icon"
                          title={commonText.copyPath}
                          aria-label={zh.renderCustomItemSectionAriaLabel(item.name)}
                          onClick={() =>
                            void copyWithFeedback(`plugin:${item.path}`, item.path)
                          }
                        >
                          <Show
                            when={copiedId() === `plugin:${item.path}`}
                            fallback={<Copy size={ICON_SIZE.xs} />}
                          >
                            <Check size={ICON_SIZE.xs} />
                          </Show>
                        </button>
                      </div>
                    </Show>
                  </div>
                );
              }}
            </For>
          </div>
        </div>
      </Show>
    );
  }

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
                        {item.enabled ? commonText.enabled : commonText.disabled}
                      </span>
                    </div>
                    <button
                      type="button"
                      class="icon"
                      title={commonText.copyPath}
                      aria-label={zh.renderCustomItemSectionAriaLabel(item.name)}
                      onClick={() => void copyWithFeedback(`path:${item.path}`, item.path)}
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
    <div
      class="diag-panel"
      classList={{
        "is-modal-surface": isModal(),
        "is-settings-embedded": isSettingsEmbedded(),
      }}
    >
      <Show when={!isSettingsEmbedded()}>
        <header class="diag-header">
          <div class="diag-header-title">
            <Stethoscope size={15} />
            <strong>{zh.strong}</strong>
            <Show when={props.hostLabel || props.host}>
              <span class="diag-host-chip">{props.hostLabel || props.host}</span>
            </Show>
          </div>
          <div class="diag-header-actions">
            <button
              type="button"
              class="icon"
              title={zh.panelContentTitle}
              aria-label={zh.panelContentTitle}
              disabled={currentTabBusy()}
              onClick={handleRefreshCurrentTab}
            >
              <RefreshCw size={13} classList={{ spin: currentTabBusy() }} />
            </button>
            <Show when={props.onClose}>
              <button
                type="button"
                class="icon"
                title={zh.panelContentTitle2}
                aria-label={zh.panelContentTitle2}
                onClick={() => props.onClose?.()}
              >
                <X size={14} />
              </button>
            </Show>
          </div>
        </header>
      </Show>

      <nav class="diag-tabs" role="tablist" aria-label={zh.panelContentAriaLabel}>
        <div class="diag-tabs-list">
          {(
            [
              { id: "customizations", label: zh.panelContentLabel, icon: Puzzle },
              { id: "recovery", label: zh.panelContentLabel2, icon: ArchiveRestore },
              { id: "memory", label: zh.panelContentLabel3, icon: Cpu },
              { id: "logs", label: zh.panelContentLabel4, icon: ScrollText },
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
        </div>
        <Show when={isSettingsEmbedded()}>
          <div class="diag-tabs-actions">
            <button
              type="button"
              class="secondary compact"
              title={zh.panelContentTitle}
              aria-label={zh.panelContentTitle}
              disabled={currentTabBusy()}
              onClick={handleRefreshCurrentTab}
            >
              <RefreshCw size={ICON_SIZE.xs} classList={{ spin: currentTabBusy() }} />
              {commonText.refresh}
            </button>
          </div>
        </Show>
      </nav>

      <Show when={notice()}>
        {(item) => (
          <div class={`diag-banner ${item().kind}`} role="status">
            <span>{item().text}</span>
            <button
              type="button"
              class="icon"
              aria-label={commonText.dismissNotice}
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
                    placeholder={zh.panelContentPlaceholder}
                    value={customSearch()}
                    onInput={(e) => setCustomSearch(e.currentTarget.value)}
                  />
                  <Show when={customSearch()}>
                    <button
                      type="button"
                      class="icon"
                      aria-label={commonText.clearSearch}
                      onClick={() => setCustomSearch("")}
                    >
                      <X size={12} />
                    </button>
                  </Show>
                </div>
              </div>

              <div class="diag-filter-pills" role="group" aria-label={zh.panelContentAriaLabel4}>
                {(
                  [
                    { id: "all", label: commonText.all, count: customCounts().all },
                    { id: "mcp", label: "MCP", count: customCounts().mcp },
                    { id: "skills", label: "Skills", count: customCounts().skills },
                    { id: "rules", label: "Rules", count: customCounts().rules },
                    { id: "workflows", label: "Workflows", count: customCounts().workflows },
                    { id: "plugins", label: zh.panelContentLabel6, count: customCounts().plugins },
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
                    <span>{zh.span3}</span>
                  </div>
                }
              >
                <Show
                  when={inventory()}
                  fallback={
                    <div class="diag-empty">
                      <Puzzle size={22} />
                      <p>{props.host ? zh.p : zh.p2}</p>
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
                                ? zh.p3
                                : zh.p4}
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
                                <h4>{zh.h4}</h4>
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
                                            {srv.enabled ? commonText.enabled : commonText.disabled}
                                          </span>
                                          <Show when={srv.statusNote}>
                                            <span class="diag-note-tag">{srv.statusNote}</span>
                                          </Show>
                                        </div>
                                        <label
                                          class="diag-switch"
                                          aria-label={zh.panelContentAriaLabel5(srv.name)}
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
                                          title={zh.panelContentTitle3}
                                          aria-label={zh.panelContentTitle3}
                                          onClick={() =>
                                            void copyWithFeedback(`mcp:${srv.sourcePath}`, srv.sourcePath)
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
                          {renderLsPluginsSection(fc().plugins)}
                        </Show>

                        {/* Skills */}
                        <Show when={showSkills()}>
                          {renderCustomItemSection(zh.panelContent, fc().skills, "skill")}
                        </Show>

                        {/* Rules */}
                        <Show when={showRules()}>
                          {renderCustomItemSection(zh.panelContent2, fc().rules, "rule")}
                        </Show>

                        {/* Workflows */}
                        <Show when={showWorkflows()}>
                          {renderCustomItemSection(zh.panelContent3, fc().workflows, "workflow")}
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
                  <strong>{zh.strong2}</strong>
                  <p>
                    {zh.p5}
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
                    {zh.secondary}
                  </button>
                  <button
                    type="button"
                    class="primary compact"
                    disabled={snapshotting() || !props.host}
                    onClick={() => void createIndexSnapshot()}
                  >
                    <Camera size={12} />
                    {snapshotting() ? zh.primary : zh.primary2}
                  </button>
                </div>
              </div>

              <Show when={lastSnapshot()}>
                {(snap) => (
                  <div class="diag-snapshot-ok">
                    <CheckCircle2 size={14} />
                    <div class="diag-snapshot-info">
                      <strong>{zh.strong3}{snap().count}{zh.strong4}</strong>
                      <code title={snap().snapshotPath}>{snap().snapshotPath}</code>
                    </div>
                    <button
                      type="button"
                      class="icon"
                      title={zh.panelContentTitle4}
                      aria-label={zh.panelContentTitle4}
                      onClick={() => void copyWithFeedback("snap", snap().snapshotPath)}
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
                    <span>{zh.span4}</span>
                  </div>
                }
              >
                <Show
                  when={orphans().length > 0}
                  fallback={
                    <div class="diag-empty">
                      <ShieldCheck size={22} />
                      <p>{zh.p6}</p>
                    </div>
                  }
                >
                  <div class="diag-group">
                    <div class="diag-group-head">
                      <h4>{zh.h42}</h4>
                      <span class="diag-count-pill">{orphans().length}{zh.diagCountPill}</span>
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
                                  title={commonText.copySessionId}
                                  aria-label={commonText.copySessionId}
                                  onClick={() => void copyWithFeedback(`id:${item.cascadeId}`, item.cascadeId)}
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
                                {zh.diagMetaChip}{formatModifiedTime(item.modifiedAt)}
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
                                    ? zh.primary3
                                    : zh.primary4
                                }
                                onClick={() => props.onOpenConversation?.(item.cascadeId)}
                              >
                                <ExternalLink size={12} />
                                {zh.primary5}
                              </button>
                              <button
                                type="button"
                                class="secondary compact"
                                disabled={exportingId() === item.cascadeId}
                                onClick={() => void handleExportOrphan(item)}
                              >
                                <Download size={12} />
                                {exportingId() === item.cascadeId ? zh.secondary2 : zh.secondary3}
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
                    <p>{zh.p7}</p>
                    <Show when={props.onConnect && props.host}>
                      <button
                        type="button"
                        class="primary compact"
                        onClick={() => props.onConnect?.()}
                      >
                        <Plug size={13} />
                        {zh.primary6}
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
                        fallback={<span>{zh.span5}</span>}
                      >
                        <span class="spinner" />
                        <span>{zh.span6}</span>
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
                              {zh.diagMemLabel}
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
                            <span>{zh.span7}</span>
                            <span>{zh.span8}</span>
                            <span>4.0 GB+</span>
                          </div>
                        </div>

                        <div class="diag-mem-grid">
                          <div class="diag-mem-stat">
                            <span>{zh.span9}</span>
                            <code>{info().pid ?? commonText.unknown}</code>
                          </div>
                          <div class="diag-mem-stat">
                            <span>{zh.span10}</span>
                            <code>{info().version || commonText.unknown}</code>
                          </div>
                          <div class="diag-mem-stat">
                            <span>{zh.span11}</span>
                            <code title={info().processName}>
                              {info().processName || "language_server"}
                            </code>
                          </div>
                          <div class="diag-mem-stat">
                            <span>{zh.span12}</span>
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
                      <strong>{zh.strong5}</strong>
                      <span
                        class={`diag-status-pill ${(props.activeStreams ?? 0) === 0 ? "ok" : "warn"}`}
                      >
                        {(props.activeStreams ?? 0) === 0
                          ? zh.span13
                          : zh.span14(props.activeStreams)}
                      </span>
                    </div>
                    <p>
                      {zh.p8}
                    </p>
                  </div>

                  <Show when={remainingCooldownMs() > 0}>
                    <div class="diag-cooldown-bar">
                      <Clock size={12} />
                      <span>
                        {zh.span15}{formatCooldown(remainingCooldownMs())}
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
                      <span>{zh.span16}</span>
                    </label>

                    <div class="diag-action-card-btns">
                      <Show when={remainingCooldownMs() > 0}>
                        <button
                          type="button"
                          class="secondary compact"
                          disabled={restarting()}
                          onClick={() => void handleSmoothRestart(true)}
                        >
                          {zh.secondary4}
                        </button>
                      </Show>
                      <button
                        type="button"
                        class="primary compact"
                        disabled={restarting() || remainingCooldownMs() > 0}
                        onClick={() => void handleSmoothRestart(false)}
                      >
                        <RotateCcw size={12} classList={{ spin: restarting() }} />
                        {restarting() ? zh.primary7 : zh.strong5}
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
                    placeholder={zh.panelContentPlaceholder2}
                    value={logSearch()}
                    onInput={(e) => setLogSearch(e.currentTarget.value)}
                  />
                  <Show when={logSearch()}>
                    <button
                      type="button"
                      class="icon"
                      aria-label={zh.panelContentAriaLabel6}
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
                        {copyingReport() ? zh.primary8 : zh.primary9}
                      </>
                    }
                  >
                    <Check size={12} />
                    {zh.primary10}
                  </Show>
                </button>
              </div>

              <div class="diag-log-controls">
                <div class="diag-filter-pills" role="group" aria-label={zh.panelContentAriaLabel7}>
                  {(
                    [
                      { id: "all", label: commonText.all },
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
                    {zh.diagLogCount}{filteredLogLines().length} / {parsedLogLines().length}{zh.diagLogCount2}
                  </span>
                  <div class="diag-line-btns" role="group" aria-label={zh.panelContentAriaLabel8}>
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
                        {n}{zh.diagLogCount2}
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
                    <span>{zh.span17}</span>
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
                          ? zh.p9
                          : zh.p10}
                      </p>
                    </div>
                  }
                >
                  <div class="diag-log-viewer" role="log" aria-label={zh.panelContentAriaLabel9}>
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

  let modalFrameRef: HTMLDivElement | undefined;
  let savedTrigger: FocusTarget | null = null;
  const modalOpen = createMemo(() => isVisible() && isModal());
  createEffect(() => {
    if (!modalOpen()) return;
    savedTrigger = captureOverlayTrigger(savedTrigger, modalFrameRef);
    queueMicrotask(() => {
      if (modalOpen() && modalFrameRef && isTopmostModal(modalFrameRef)) {
        restoreOverlayFocus(modalFrameRef);
      }
    });
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || isCompositionKey(e) || !isTopmostModal(modalFrameRef)) return;
      if (e.key === "Escape") {
        if (!props.onClose) return;
        e.preventDefault();
        props.onClose();
      } else if (modalFrameRef) {
        trapOverlayTab(e, modalFrameRef);
      }
    };
    window.addEventListener("keydown", onKey, true);
    onCleanup(() => {
      window.removeEventListener("keydown", onKey, true);
      queueMicrotask(() => {
        if (!modalOpen()) {
          const trigger = savedTrigger;
          savedTrigger = null;
          restoreOverlayFocus(trigger);
        }
      });
    });
  });

  return (
    <Show when={isVisible()}>
      <Show
        when={isModal()}
        fallback={panelContent()}
      >
        <div
          class="diag-modal-backdrop"
          data-ag-overlay="fullscreen"
          role="dialog"
          aria-modal="true"
          aria-label={zh.strong}
          onClick={(e) => {
            if (e.target === e.currentTarget) props.onClose?.();
          }}
        >
          <div class="diag-modal-frame" ref={modalFrameRef} tabindex={-1}>{panelContent()}</div>
        </div>
      </Show>
    </Show>
  );
}
