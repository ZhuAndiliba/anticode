import { invoke } from "@tauri-apps/api/core";
import {
  Check,
  Database,
  Download,
  Keyboard,
  RefreshCw,
  RotateCcw,
  Trash2,
  Upload,
} from "lucide-solid";
import { For, Show, createMemo, createSignal, onCleanup, onMount } from "solid-js";
import {
  formatBytes,
  normalizeAppSettings,
  type AppSettings,
  type CacheClearResult,
  type StorageStats,
} from "../types";
import { askConfirm } from "./ConfirmDialog";

export type ShortcutActionId =
  | "globalSearch"
  | "quickOpen"
  | "newChat"
  | "openBtw"
  | "chatFind"
  | "openSettings";

export type ShortcutDefinition = {
  id: ShortcutActionId;
  label: string;
  description: string;
  defaultCombo: string;
};

export const SHORTCUT_DEFINITIONS: readonly ShortcutDefinition[] = [
  {
    id: "globalSearch",
    label: "全局搜索会话与消息",
    description: "跨主机与项目快速检索历史会话与内容",
    defaultCombo: "Ctrl+K",
  },
  {
    id: "quickOpen",
    label: "快速打开文件",
    description: "在当前工作区按路径模糊跳转代码文件",
    defaultCombo: "Ctrl+P",
  },
  {
    id: "newChat",
    label: "新建对话",
    description: "在当前项目中发起一条新会话",
    defaultCombo: "Ctrl+N",
  },
  {
    id: "openBtw",
    label: "打开 /btw 旁路快问",
    description: "不打断主对话流，随时展开临时旁路问答卡",
    defaultCombo: "Ctrl+Shift+B",
  },
  {
    id: "chatFind",
    label: "当前会话内查找",
    description: "在当前聊天记录中高亮定位关键词",
    defaultCombo: "Ctrl+F",
  },
  {
    id: "openSettings",
    label: "打开配置中心",
    description: "进入设置与客户端管理界面",
    defaultCombo: "Ctrl+,",
  },
];

export function formatKeyboardEventCombo(event: KeyboardEvent): string | null {
  const key = event.key;
  if (["Control", "Shift", "Alt", "Meta"].includes(key)) return null;
  const parts: string[] = [];
  if (event.ctrlKey || event.metaKey) parts.push("Ctrl");
  if (event.altKey) parts.push("Alt");
  if (event.shiftKey) parts.push("Shift");
  if (parts.length === 0) return null;
  const normalizedKey =
    key.length === 1 ? key.toUpperCase() : key === " " ? "Space" : key;
  parts.push(normalizedKey);
  return parts.join("+");
}

export function matchesShortcutCombo(event: KeyboardEvent, combo: string): boolean {
  const actual = formatKeyboardEventCombo(event);
  if (!actual) return false;
  return actual.toLowerCase() === combo.trim().toLowerCase();
}

export type SettingsShortcutsDataTabProps = {
  settings: AppSettings;
  savingSettings: boolean;
  onUpdateSettings: (patch: Partial<AppSettings>) => Promise<void>;
  searchQuery?: string;
};

export function SettingsShortcutsDataTab(props: SettingsShortcutsDataTabProps) {
  const [recordingId, setRecordingId] = createSignal<ShortcutActionId | null>(null);
  const [stats, setStats] = createSignal<StorageStats | null>(null);
  const [loadingStats, setLoadingStats] = createSignal(false);
  const [clearing, setClearing] = createSignal(false);
  const [clearLogs, setClearLogs] = createSignal(true);
  const [clearConvCache, setClearConvCache] = createSignal(false);
  const [clearSnapshots, setClearSnapshots] = createSignal(false);
  const [notice, setNotice] = createSignal<string | null>(null);
  const [error, setError] = createSignal<string | null>(null);
  let importInputEl: HTMLInputElement | undefined;

  function showNotice(msg: string) {
    setNotice(msg);
    setError(null);
    window.setTimeout(() => {
      if (notice() === msg) setNotice(null);
    }, 3400);
  }

  async function refreshStats() {
    setLoadingStats(true);
    try {
      const res = await invoke<StorageStats>("get_storage_stats");
      setStats(res);
    } catch (err) {
      setError(`读取存储占用失败：${String(err)}`);
    } finally {
      setLoadingStats(false);
    }
  }

  onMount(() => {
    void refreshStats();
    const onKeyDown = (e: KeyboardEvent) => {
      const targetId = recordingId();
      if (!targetId) return;
      e.preventDefault();
      e.stopPropagation();
      if (e.key === "Escape") {
        setRecordingId(null);
        return;
      }
      const combo = formatKeyboardEventCombo(e);
      if (!combo) return;
      setRecordingId(null);
      const next = { ...(props.settings.customKeybindings ?? {}), [targetId]: combo };
      void props.onUpdateSettings({ customKeybindings: next }).then(() => {
        showNotice(`已更新快捷键为 ${combo}`);
      });
    };
    window.addEventListener("keydown", onKeyDown, true);
    onCleanup(() => window.removeEventListener("keydown", onKeyDown, true));
  });

  function effectiveCombo(def: ShortcutDefinition): string {
    return props.settings.customKeybindings?.[def.id] || def.defaultCombo;
  }

  function resetShortcut(id: ShortcutActionId) {
    const next = { ...(props.settings.customKeybindings ?? {}) };
    delete next[id];
    void props.onUpdateSettings({ customKeybindings: next }).then(() => {
      showNotice("已恢复默认快捷键");
    });
  }

  function resetAllShortcuts() {
    void props.onUpdateSettings({ customKeybindings: {} }).then(() => {
      showNotice("已恢复全部默认快捷键");
    });
  }

  function exportSettingsJson() {
    const payload = {
      schema: "antigravity-desktop-settings-v1",
      exportedAt: new Date().toISOString(),
      note: "已自动剔除所有 SSH 密码、私钥口令与登录令牌",
      settings: props.settings,
    };
    const blob = new Blob([JSON.stringify(payload, null, 2)], {
      type: "application/json;charset=utf-8",
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `antigravity-desktop-settings-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    URL.revokeObjectURL(url);
    showNotice("已导出脱敏配置文件");
  }

  async function handleImportFile(file: File) {
    setError(null);
    try {
      const text = await file.text();
      const parsed = JSON.parse(text) as { settings?: Partial<AppSettings> } & Partial<AppSettings>;
      const rawSettings =
        parsed && typeof parsed === "object" && parsed.settings && typeof parsed.settings === "object"
          ? parsed.settings
          : parsed;
      const normalized = normalizeAppSettings(rawSettings);
      const confirmed = await askConfirm({
        title: "导入客户端配置",
        message: "确认用导入的配置覆盖当前客户端偏好设置吗？SSH 主机密钥与账号登录态不会被改动。",
        confirmLabel: "确认导入",
      });
      if (!confirmed) return;
      await props.onUpdateSettings(normalized);
      showNotice("配置已导入并立即生效");
    } catch (err) {
      setError(`导入配置失败（请确认 JSON 格式正确）：${String(err)}`);
    }
  }

  async function handleClearCaches() {
    if (!clearLogs() && !clearConvCache() && !clearSnapshots()) return;
    const confirmed = await askConfirm({
      title: "清理本地缓存与日志",
      message: "仅清理本客户端的本地日志、列表缓存或索引快照，不会删除语言服务里的真实历史对话记录。确认继续？",
      confirmLabel: "开始清理",
      tone: "danger",
    });
    if (!confirmed) return;
    setClearing(true);
    setError(null);
    try {
      const res = await invoke<CacheClearResult>("clear_app_caches", {
        clearLogs: clearLogs(),
        clearConversationCache: clearConvCache(),
        clearSnapshots: clearSnapshots(),
      });
      setStats(res.stats);
      showNotice(`清理完成，共释放 ${formatBytes(res.clearedBytes)}`);
    } catch (err) {
      setError(`清理失败：${String(err)}`);
    } finally {
      setClearing(false);
    }
  }

  const query = () => (props.searchQuery ?? "").trim().toLowerCase();
  const visibleShortcuts = createMemo(() => {
    const q = query();
    if (!q) return SHORTCUT_DEFINITIONS;
    return SHORTCUT_DEFINITIONS.filter(
      (def) =>
        def.label.toLowerCase().includes(q) ||
        def.description.toLowerCase().includes(q) ||
        effectiveCombo(def).toLowerCase().includes(q),
    );
  });

  const hasCustomShortcuts = () => Object.keys(props.settings.customKeybindings ?? {}).length > 0;

  return (
    <section class="settings-section">
      <div class="settings-section-head">
        <div>
          <h2>快捷键与数据管理</h2>
          <p>查看与微调全局快捷键，一键导出/导入脱敏配置，以及管理本地日志和缓存空间。</p>
        </div>
      </div>

      <Show when={error()}>
        <div class="notice error">{error()}</div>
      </Show>
      <Show when={notice()}>
        <div class="notice ok">
          <Check size={13} /> {notice()}
        </div>
      </Show>

      {/* Shortcuts card */}
      <div class="settings-card">
        <div class="settings-card-head">
          <div class="settings-card-title">
            <Keyboard size={16} />
            <div>
              <h3>全局快捷键</h3>
              <p>点击「录制」后直接按下组合键（需包含 Ctrl / Alt）即可替换，按 Esc 取消。</p>
            </div>
          </div>
          <Show when={hasCustomShortcuts()}>
            <button
              type="button"
              class="secondary compact"
              disabled={props.savingSettings}
              onClick={resetAllShortcuts}
            >
              <RotateCcw size={13} />
              全部恢复默认
            </button>
          </Show>
        </div>

        <div class="shortcut-list">
          <For each={visibleShortcuts()}>
            {(def) => {
              const combo = () => effectiveCombo(def);
              const isCustom = () => Boolean(props.settings.customKeybindings?.[def.id]);
              const isRec = () => recordingId() === def.id;
              return (
                <div class="shortcut-row">
                  <div class="shortcut-info">
                    <strong>{def.label}</strong>
                    <span>{def.description}</span>
                  </div>
                  <div class="shortcut-controls">
                    <kbd class="shortcut-kbd" classList={{ custom: isCustom(), recording: isRec() }}>
                      {isRec() ? "请按下组合键..." : combo()}
                    </kbd>
                    <button
                      type="button"
                      class="secondary compact"
                      disabled={props.savingSettings}
                      onClick={() => setRecordingId(isRec() ? null : def.id)}
                    >
                      {isRec() ? "取消" : "录制"}
                    </button>
                    <Show when={isCustom()}>
                      <button
                        type="button"
                        class="secondary compact"
                        title="恢复默认"
                        disabled={props.savingSettings}
                        onClick={() => resetShortcut(def.id)}
                      >
                        <RotateCcw size={12} />
                      </button>
                    </Show>
                  </div>
                </div>
              );
            }}
          </For>
        </div>
      </div>

      {/* Config Export / Import card */}
      <div class="settings-card">
        <div class="settings-card-head">
          <div class="settings-card-title">
            <Download size={16} />
            <div>
              <h3>配置导出与导入</h3>
              <p>导出文件仅包含工作流偏好、快捷键与项目显示设置，自动排除任何 SSH 密钥与密码。</p>
            </div>
          </div>
        </div>

        <div class="data-action-row">
          <button type="button" class="secondary" onClick={exportSettingsJson}>
            <Download size={14} />
            导出配置 JSON
          </button>
          <button
            type="button"
            class="secondary"
            disabled={props.savingSettings}
            onClick={() => importInputEl?.click()}
          >
            <Upload size={14} />
            导入配置 JSON
          </button>
          <input
            ref={importInputEl}
            type="file"
            accept="application/json,.json"
            style={{ display: "none" }}
            onChange={(e) => {
              const f = e.currentTarget.files?.[0];
              if (f) void handleImportFile(f);
              e.currentTarget.value = "";
            }}
          />
        </div>
      </div>

      {/* Storage & Cache cleanup card */}
      <div class="settings-card">
        <div class="settings-card-head">
          <div class="settings-card-title">
            <Database size={16} />
            <div>
              <h3>本地日志与缓存清理</h3>
              <p>清理客户端侧缓存不会影响本机或远端语言服务保存的真实对话记录。</p>
            </div>
          </div>
          <button
            type="button"
            class="secondary compact"
            disabled={loadingStats()}
            onClick={() => void refreshStats()}
          >
            <RefreshCw size={13} classList={{ spin: loadingStats() }} />
            刷新占用
          </button>
        </div>

        <div class="storage-grid">
          <label class="storage-item">
            <input
              type="checkbox"
              checked={clearLogs()}
              onChange={(e) => setClearLogs(e.currentTarget.checked)}
            />
            <div class="storage-item-body">
              <strong>客户端运行日志 (app.log)</strong>
              <span>{stats()?.logPath || "尚未生成日志文件"}</span>
            </div>
            <span class="storage-size">{formatBytes(stats()?.logBytes ?? 0)}</span>
          </label>

          <label class="storage-item">
            <input
              type="checkbox"
              checked={clearConvCache()}
              onChange={(e) => setClearConvCache(e.currentTarget.checked)}
            />
            <div class="storage-item-body">
              <strong>会话列表本地缓存 (conversations.json)</strong>
              <span>下次连接主机时会自动从语言服务重新同步</span>
            </div>
            <span class="storage-size">{formatBytes(stats()?.cacheBytes ?? 0)}</span>
          </label>

          <label class="storage-item">
            <input
              type="checkbox"
              checked={clearSnapshots()}
              onChange={(e) => setClearSnapshots(e.currentTarget.checked)}
            />
            <div class="storage-item-body">
              <strong>历史索引快照 (snapshots/)</strong>
              <span>诊断面板生成的每日会话 ID 备份快照</span>
            </div>
            <span class="storage-size">{formatBytes(stats()?.snapshotsBytes ?? 0)}</span>
          </label>
        </div>

        <div class="storage-footer">
          <span class="storage-total">总计占用：{formatBytes(stats()?.totalBytes ?? 0)}</span>
          <button
            type="button"
            class="danger compact"
            disabled={clearing() || (!clearLogs() && !clearConvCache() && !clearSnapshots())}
            onClick={() => void handleClearCaches()}
          >
            <Trash2 size={13} />
            {clearing() ? "清理中..." : "清理选中项"}
          </button>
        </div>
      </div>
    </section>
  );
}
