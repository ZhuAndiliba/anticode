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
import { commonText, settingsShortcutsDataTabText as zh } from "../locales/zh-CN";
import {
  CURRENT_KEYBINDINGS_VERSION,
  detectHostPlatform,
  formatKeyboardEventCombo,
  formatShortcutDisplay,
  formatShortcutTokens,
  matchesShortcutCombo,
} from "../lib/hotkeys";

export {
  formatKeyboardEventCombo,
  formatShortcutDisplay,
  formatShortcutTokens,
  matchesShortcutCombo,
};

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
    label: zh.shortcutDefinitionsLabel,
    description: zh.shortcutDefinitionsDescription,
    defaultCombo: "Mod+K",
  },
  {
    id: "quickOpen",
    label: zh.shortcutDefinitionsLabel2,
    description: zh.shortcutDefinitionsDescription2,
    defaultCombo: "Mod+P",
  },
  {
    id: "newChat",
    label: commonText.newChat,
    description: zh.shortcutDefinitionsDescription3,
    defaultCombo: "Mod+N",
  },
  {
    id: "openBtw",
    label: zh.shortcutDefinitionsLabel4,
    description: zh.shortcutDefinitionsDescription4,
    defaultCombo: "Mod+Shift+B",
  },
  {
    id: "chatFind",
    label: zh.shortcutDefinitionsLabel5,
    description: zh.shortcutDefinitionsDescription5,
    defaultCombo: "Mod+F",
  },
  {
    id: "openSettings",
    label: zh.shortcutDefinitionsLabel6,
    description: zh.shortcutDefinitionsDescription6,
    defaultCombo: "Mod+,",
  },
];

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
      setError(zh.refreshStats(String(err)));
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
      void props
        .onUpdateSettings({
          customKeybindings: next,
          keybindingsVersion: CURRENT_KEYBINDINGS_VERSION,
        })
        .then(() => {
          showNotice(zh.onKeyDown(formatShortcutDisplay(combo)));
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
    void props
      .onUpdateSettings({
        customKeybindings: next,
        keybindingsVersion: CURRENT_KEYBINDINGS_VERSION,
      })
      .then(() => {
        showNotice(zh.resetShortcut);
      });
  }

  function resetAllShortcuts() {
    void props
      .onUpdateSettings({
        customKeybindings: {},
        keybindingsVersion: CURRENT_KEYBINDINGS_VERSION,
      })
      .then(() => {
        showNotice(zh.resetAllShortcuts);
      });
  }

  function exportSettingsJson() {
    const payload = {
      schema: "antigravity-desktop-settings-v1",
      exportedAt: new Date().toISOString(),
      note: zh.payloadNote,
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
    showNotice(zh.exportSettingsJson);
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
        title: zh.confirmedTitle,
        message: zh.confirmedMessage,
        confirmLabel: zh.confirmedConfirmLabel,
      });
      if (!confirmed) return;
      await props.onUpdateSettings(normalized);
      showNotice(zh.handleImportFile);
    } catch (err) {
      setError(zh.handleImportFile2(String(err)));
    }
  }

  async function handleClearCaches() {
    if (!clearLogs() && !clearConvCache() && !clearSnapshots()) return;
    const confirmed = await askConfirm({
      title: zh.confirmedTitle2,
      message: zh.confirmedMessage2,
      confirmLabel: zh.confirmedConfirmLabel2,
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
      showNotice(zh.handleClearCaches(formatBytes(res.clearedBytes)));
    } catch (err) {
      setError(zh.handleClearCaches2(String(err)));
    } finally {
      setClearing(false);
    }
  }

  const query = () => (props.searchQuery ?? "").trim().toLowerCase();
  const visibleShortcuts = createMemo(() => {
    const q = query();
    if (!q) return SHORTCUT_DEFINITIONS;
    const isMac = detectHostPlatform() === "macos";
    return SHORTCUT_DEFINITIONS.filter((def) => {
      const combo = effectiveCombo(def);
      const display = formatShortcutDisplay(combo);
      const macAliasMatch =
        isMac && display.includes("⌘") && ("cmd".includes(q) || "command".includes(q));
      return (
        def.label.toLowerCase().includes(q) ||
        def.description.toLowerCase().includes(q) ||
        combo.toLowerCase().includes(q) ||
        display.toLowerCase().includes(q) ||
        macAliasMatch
      );
    });
  });

  const hasCustomShortcuts = () => Object.keys(props.settings.customKeybindings ?? {}).length > 0;

  return (
    <section class="settings-section">
      <div class="settings-section-head">
        <div>
          <h2>{zh.h2}</h2>
          <p>{zh.p}</p>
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
              <h3>{zh.h3}</h3>
              <p>{zh.p2}</p>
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
              {zh.secondary}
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
                      {isRec() ? zh.shortcutKbd : formatShortcutDisplay(combo())}
                    </kbd>
                    <button
                      type="button"
                      class="secondary compact"
                      disabled={props.savingSettings}
                      onClick={() => setRecordingId(isRec() ? null : def.id)}
                    >
                      {isRec() ? commonText.cancel : zh.secondary3}
                    </button>
                    <Show when={isCustom()}>
                      <button
                        type="button"
                        class="secondary compact"
                        title={zh.title}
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
              <h3>{zh.h32}</h3>
              <p>{zh.p3}</p>
            </div>
          </div>
        </div>

        <div class="data-action-row">
          <button type="button" class="secondary" onClick={exportSettingsJson}>
            <Download size={14} />
            {zh.secondary4}
          </button>
          <button
            type="button"
            class="secondary"
            disabled={props.savingSettings}
            onClick={() => importInputEl?.click()}
          >
            <Upload size={14} />
            {zh.secondary5}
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
              <h3>{zh.h33}</h3>
              <p>{zh.p4}</p>
            </div>
          </div>
          <button
            type="button"
            class="secondary compact"
            disabled={loadingStats()}
            onClick={() => void refreshStats()}
          >
            <RefreshCw size={13} classList={{ spin: loadingStats() }} />
            {zh.secondary6}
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
              <strong>{zh.strong}</strong>
              <span>{stats()?.logPath || zh.span}</span>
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
              <strong>{zh.strong2}</strong>
              <span>{zh.span2}</span>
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
              <strong>{zh.strong3}</strong>
              <span>{zh.span3}</span>
            </div>
            <span class="storage-size">{formatBytes(stats()?.snapshotsBytes ?? 0)}</span>
          </label>
        </div>

        <div class="storage-footer">
          <span class="storage-total">{zh.storageTotal}{formatBytes(stats()?.totalBytes ?? 0)}</span>
          <button
            type="button"
            class="danger compact"
            disabled={clearing() || (!clearLogs() && !clearConvCache() && !clearSnapshots())}
            onClick={() => void handleClearCaches()}
          >
            <Trash2 size={13} />
            {clearing() ? zh.danger : zh.danger2}
          </button>
        </div>
      </div>
    </section>
  );
}
