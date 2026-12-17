import {
  AlertTriangle,
  Box,
  CheckCircle2,
  ExternalLink,
  FolderOpen,
  PackagePlus,
  Power,
  PowerOff,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  Sliders,
  Trash2,
  Unplug,
  X,
} from "lucide-solid";
import { For, Show, createEffect, createMemo, createSignal, onCleanup, type JSX } from "solid-js";
import { commonText, settingsPluginsTabText as zh } from "../locales/zh-CN";
import { isNativeDialogAvailable, pickLocalDirectory, pickLocalFile } from "../lib/nativeDialog";
import { pluginEventBus } from "../plugins/events";
import { pluginHost } from "../plugins/host";
import { SlotHost } from "../plugins/SlotHost";
import type { InstalledPluginInfo, PluginSettingsSchemaProperty } from "../plugins/types";
import { askConfirm } from "./ConfirmDialog";
import "./SettingsPluginsTab.css";

export type SettingsPluginsTabProps = {
  searchQuery?: string;
};

export function SettingsPluginsTab(props: SettingsPluginsTabProps): JSX.Element {
  const [devDirInput, setDevDirInput] = createSignal("");
  const [packagePathInput, setPackagePathInput] = createSignal("");
  const [browsingKind, setBrowsingKind] = createSignal<"devDir" | "package" | null>(null);
  const isBrowsing = () => browsingKind() !== null;
  const nativeDialogAvailable = isNativeDialogAvailable();
  let alive = true;
  let devDirInputRef: HTMLInputElement | undefined;
  let devDirBrowseBtnRef: HTMLButtonElement | undefined;
  let packagePathInputRef: HTMLInputElement | undefined;
  let packageBrowseBtnRef: HTMLButtonElement | undefined;
  onCleanup(() => {
    alive = false;
  });
  const [selectedId, setSelectedId] = createSignal<string | null>(null);
  const [busyAction, setBusyAction] = createSignal<string | null>(null);
  const [notice, setNotice] = createSignal<{ text: string; tone: "success" | "info" } | null>(null);
  const [error, setError] = createSignal<string | null>(null);

  // Settings values for the currently selected plugin (schema-driven form)
  const [pluginSettings, setPluginSettings] = createSignal<Record<string, unknown>>({});
  const [loadingSettings, setLoadingSettings] = createSignal(false);
  const [savingKey, setSavingKey] = createSignal<string | null>(null);

  const filteredPlugins = createMemo(() => {
    const q = (props.searchQuery ?? "").trim().toLowerCase();
    const list = pluginHost.plugins();
    if (!q) return list;
    return list.filter((p) => {
      const hay = `${p.name} ${p.id} ${p.description ?? ""} ${p.category ?? ""} ${p.permissions.join(" ")}`.toLowerCase();
      return hay.includes(q);
    });
  });

  const selectedPlugin = createMemo<InstalledPluginInfo | null>(() => {
    const list = filteredPlugins();
    const current = selectedId();
    if (current) {
      const exact = list.find((p) => p.id === current);
      if (exact) return exact;
    }
    return list[0] ?? null;
  });

  // Sync selectedId when list changes
  createEffect(() => {
    const picked = selectedPlugin();
    if (picked && selectedId() !== picked.id) {
      setSelectedId(picked.id);
    } else if (!picked && selectedId() !== null) {
      setSelectedId(null);
    }
  });

  // Load settings whenever selected plugin changes and live-sync updates emitted via ctx.settings.set()
  createEffect(() => {
    const plugin = selectedPlugin();
    if (!plugin) {
      setPluginSettings({});
      return;
    }
    const id = plugin.id;
    setLoadingSettings(true);
    void pluginHost
      .getPluginSettings(id)
      .then((data) => {
        if (selectedPlugin()?.id === id) {
          setPluginSettings(data ?? {});
        }
      })
      .catch((err) => {
        if (selectedPlugin()?.id === id) {
          setError(zh.errorAction("读取插件设置", err));
        }
      })
      .finally(() => {
        if (selectedPlugin()?.id === id) {
          setLoadingSettings(false);
        }
      });

    const unsub = pluginEventBus.subscribe("plugin.settingsChanged", (payload) => {
      if (!payload || typeof payload !== "object") return;
      const evt = payload as { pluginId?: unknown; settings?: unknown };
      if (evt.pluginId === id && evt.settings && typeof evt.settings === "object") {
        setPluginSettings({ ...(evt.settings as Record<string, unknown>) });
      }
    });
    onCleanup(unsub);
  });

  const hasCustomSettingsPanel = createMemo(() => {
    const plugin = selectedPlugin();
    if (!plugin || plugin.status !== "enabled") return false;
    pluginHost.slotsVersion();
    return pluginHost.getSlotEntries("settings.panel", plugin.id).length > 0;
  });

  const schemaEntries = createMemo<Array<[string, PluginSettingsSchemaProperty]>>(() => {
    const schema = selectedPlugin()?.contributes?.settingsSchema;
    if (!schema || typeof schema !== "object" || !schema.properties) return [];
    return Object.entries(schema.properties);
  });

  const selectedViews = createMemo(() => {
    const plugin = selectedPlugin();
    if (!plugin) return [];
    return pluginHost.getViewsForPlugin(plugin.id);
  });

  async function runAction(actionKey: string, actionLabel: string, fn: () => Promise<void>) {
    setBusyAction(actionKey);
    setError(null);
    setNotice(null);
    try {
      await fn();
    } catch (err) {
      setError(zh.errorAction(actionLabel, err));
    } finally {
      setBusyAction(null);
    }
  }

  async function handleBrowseDevDir() {
    if (!nativeDialogAvailable || isBrowsing() || busyAction() !== null) return;
    setBrowsingKind("devDir");
    let didPick = false;
    try {
      const picked = await pickLocalDirectory({
        title: zh.browseDevDirTitle,
        defaultPath: devDirInput().trim() || undefined,
      });
      if (!alive) return;
      if (picked) {
        didPick = true;
        setDevDirInput(picked);
      }
    } finally {
      if (alive) {
        setBrowsingKind(null);
        queueMicrotask(() => {
          if (!alive) return;
          const el = didPick
            ? devDirInputRef
            : (devDirBrowseBtnRef?.isConnected && !devDirBrowseBtnRef.disabled
                ? devDirBrowseBtnRef
                : devDirInputRef);
          if (el?.isConnected && !el.disabled) el.focus();
        });
      }
    }
  }

  async function handleBrowsePackage() {
    if (!nativeDialogAvailable || isBrowsing() || busyAction() !== null) return;
    setBrowsingKind("package");
    let didPick = false;
    try {
      const picked = await pickLocalFile({
        title: zh.browsePackageTitle,
        defaultPath: packagePathInput().trim() || undefined,
        filters: [{ name: zh.packageFilterName, extensions: ["agplugin", "zip"] }],
      });
      if (!alive) return;
      if (picked) {
        didPick = true;
        setPackagePathInput(picked);
      }
    } finally {
      if (alive) {
        setBrowsingKind(null);
        queueMicrotask(() => {
          if (!alive) return;
          const el = didPick
            ? packagePathInputRef
            : (packageBrowseBtnRef?.isConnected && !packageBrowseBtnRef.disabled
                ? packageBrowseBtnRef
                : packagePathInputRef);
          if (el?.isConnected && !el.disabled) el.focus();
        });
      }
    }
  }

  async function handleDevMount(ev: Event) {
    ev.preventDefault();
    if (isBrowsing() || busyAction() !== null) return;
    const dir = devDirInput().trim();
    if (!dir) return;
    await runAction("dev-mount", zh.devMountBtn, async () => {
      const info = await pluginHost.mountDevPlugin(dir);
      setDevDirInput("");
      setSelectedId(info.id);
      setNotice({ text: zh.noticeMounted(info.name || info.id), tone: "success" });
    });
  }

  async function handleInstallPackage(ev: Event) {
    ev.preventDefault();
    if (isBrowsing() || busyAction() !== null) return;
    const pkg = packagePathInput().trim();
    if (!pkg) return;
    await runAction("install-pkg", zh.installPackageBtn, async () => {
      const info = await pluginHost.installPackage(pkg);
      setPackagePathInput("");
      setSelectedId(info.id);
      setNotice({ text: zh.noticeInstalled(info.name || info.id), tone: "success" });
    });
  }

  async function handleToggleEnable(plugin: InstalledPluginInfo) {
    const enabling = plugin.status !== "enabled";
    await runAction(`toggle:${plugin.id}`, enabling ? zh.btnEnable : zh.btnDisable, async () => {
      if (enabling) {
        const info = await pluginHost.enablePlugin(plugin.id);
        setNotice({ text: zh.noticeEnabled(info.name || info.id), tone: "success" });
      } else {
        const info = await pluginHost.disablePlugin(plugin.id);
        setNotice({ text: zh.noticeDisabled(info.name || info.id), tone: "info" });
      }
    });
  }

  async function handleReload(plugin: InstalledPluginInfo) {
    await runAction(`reload:${plugin.id}`, zh.btnReload, async () => {
      await pluginHost.reloadPlugin(plugin.id);
      setNotice({ text: zh.noticeReloaded(plugin.name || plugin.id), tone: "success" });
    });
  }

  async function handleUnmount(plugin: InstalledPluginInfo) {
    await runAction(`unmount:${plugin.id}`, zh.btnUnmount, async () => {
      await pluginHost.unmountDevPlugin(plugin.id);
      setNotice({ text: zh.noticeUnmounted(plugin.name || plugin.id), tone: "info" });
    });
  }

  async function handleUninstall(plugin: InstalledPluginInfo) {
    await runAction(`uninstall:${plugin.id}`, zh.btnUninstall, async () => {
      await pluginHost.uninstallPlugin(plugin.id);
      setNotice({ text: zh.noticeUninstalled(plugin.name || plugin.id), tone: "info" });
    });
  }

  async function handlePurge(plugin: InstalledPluginInfo) {
    const confirmed = await askConfirm({
      title: zh.confirmPurgeTitle,
      message: zh.confirmPurgeMessage(plugin.name || plugin.id, plugin.id, plugin.source === "dev"),
      confirmLabel: zh.confirmPurgeAction,
      cancelLabel: commonText.cancel,
      tone: "danger",
    });
    if (!confirmed) return;

    await runAction(`purge:${plugin.id}`, zh.btnPurge, async () => {
      await pluginHost.purgePlugin(plugin.id);
      setNotice({ text: zh.noticePurged(plugin.name || plugin.id), tone: "info" });
    });
  }

  async function updateSchemaSetting(pluginId: string, key: string, value: unknown) {
    setSavingKey(key);
    setError(null);
    try {
      const updated = await pluginHost.setPluginSettings(pluginId, { [key]: value });
      setPluginSettings(updated ?? {});
      setNotice({ text: zh.noticeSettingsSaved, tone: "success" });
    } catch (err) {
      setError(zh.errorAction("保存设置", err));
    } finally {
      setSavingKey(null);
    }
  }

  const statusLabel = (status: InstalledPluginInfo["status"]) => {
    switch (status) {
      case "enabled":
        return zh.statusEnabled;
      case "disabled":
        return zh.statusDisabled;
      case "uninstalled":
        return zh.statusUninstalled;
    }
  };

  function renderSchemaField(
    pluginId: string,
    key: string,
    prop: PluginSettingsSchemaProperty,
  ): JSX.Element {
    const currentValue = () => {
      const map = pluginSettings();
      return key in map ? map[key] : prop.default;
    };
    const isBusy = () => savingKey() === key;

    return (
      <div class="plugin-schema-row">
        <div class="plugin-schema-meta">
          <label class="plugin-schema-label" for={`plugin-setting-${pluginId}-${key}`}>
            {prop.title || key}
          </label>
          <Show when={prop.description}>
            <p class="plugin-schema-desc">{prop.description}</p>
          </Show>
        </div>
        <div class="plugin-schema-control">
          <Show
            when={prop.type === "boolean"}
            fallback={
              <Show
                when={Array.isArray(prop.enum) && prop.enum.length > 0}
                fallback={
                  <Show
                    when={prop.type === "number" || prop.type === "integer"}
                    fallback={
                      <input
                        id={`plugin-setting-${pluginId}-${key}`}
                        type="text"
                        class="plugin-schema-input"
                        placeholder={prop.placeholder ?? ""}
                        value={String(currentValue() ?? "")}
                        disabled={isBusy()}
                        onChange={(ev) =>
                          void updateSchemaSetting(pluginId, key, ev.currentTarget.value)
                        }
                      />
                    }
                  >
                    <input
                      id={`plugin-setting-${pluginId}-${key}`}
                      type="number"
                      class="plugin-schema-input numeric"
                      min={prop.minimum}
                      max={prop.maximum}
                      step={prop.step ?? (prop.type === "integer" ? 1 : "any")}
                      value={currentValue() !== undefined && currentValue() !== null ? String(currentValue()) : ""}
                      disabled={isBusy()}
                      onChange={(ev) => {
                        const raw = ev.currentTarget.value.trim();
                        if (!raw) return;
                        const num = prop.type === "integer" ? Number.parseInt(raw, 10) : Number.parseFloat(raw);
                        if (Number.isFinite(num)) {
                          void updateSchemaSetting(pluginId, key, num);
                        }
                      }}
                    />
                  </Show>
                }
              >
                <select
                  id={`plugin-setting-${pluginId}-${key}`}
                  class="plugin-schema-select"
                  value={String(currentValue() ?? "")}
                  disabled={isBusy()}
                  onChange={(ev) => {
                    const raw = ev.currentTarget.value;
                    const matched = prop.enum?.find((item) => String(item) === raw);
                    void updateSchemaSetting(pluginId, key, matched !== undefined ? matched : raw);
                  }}
                >
                  <For each={prop.enum ?? []}>
                    {(opt, idx) => (
                      <option value={String(opt)}>
                        {prop.enumLabels?.[idx()] ?? String(opt)}
                      </option>
                    )}
                  </For>
                </select>
              </Show>
            }
          >
            <label class="plugin-switch">
              <input
                id={`plugin-setting-${pluginId}-${key}`}
                type="checkbox"
                checked={Boolean(currentValue())}
                disabled={isBusy()}
                onChange={(ev) =>
                  void updateSchemaSetting(pluginId, key, ev.currentTarget.checked)
                }
              />
              <span class="plugin-switch-track" />
            </label>
          </Show>
        </div>
      </div>
    );
  }

  return (
    <section class="settings-section plugin-settings-section">
      <div class="settings-section-head">
        <div>
          <h2>{zh.title}</h2>
          <p>{zh.subtitle}</p>
        </div>
        <div class="settings-head-actions">
          <button
            type="button"
            class="secondary"
            disabled={pluginHost.loading() || busyAction() !== null}
            onClick={() => void runAction("refresh", zh.refresh, async () => { await pluginHost.refresh(); })}
          >
            <RefreshCw size={13} classList={{ spin: pluginHost.loading() }} />
            <span>{zh.refresh}</span>
          </button>
        </div>
      </div>

      <Show when={error()}>
        <div class="settings-banner error" role="alert">
          <span>{error()}</span>
          <button type="button" class="icon" aria-label={commonText.dismissNotice} onClick={() => setError(null)}>
            <X size={14} />
          </button>
        </div>
      </Show>

      <Show when={notice()}>
        {(n) => (
          <div class={`settings-banner ${n().tone}`}>
            <span>{n().text}</span>
            <button type="button" class="icon" aria-label={commonText.dismissNotice} onClick={() => setNotice(null)}>
              <X size={14} />
            </button>
          </div>
        )}
      </Show>

      {/* Install & Dev Mount Controls */}
      <div class="settings-card plugin-install-card">
        <form class="plugin-path-form" onSubmit={(ev) => void handleDevMount(ev)}>
          <label class="plugin-path-label" for="plugin-dev-mount-input">
            <FolderOpen size={14} />
            <span>{zh.devMountLabel}</span>
          </label>
          <div class="plugin-path-row">
            <input
              ref={(el) => { devDirInputRef = el; }}
              id="plugin-dev-mount-input"
              type="text"
              placeholder={zh.devMountPlaceholder}
              value={devDirInput()}
              onInput={(ev) => setDevDirInput(ev.currentTarget.value)}
            />
            <button
              ref={(el) => { devDirBrowseBtnRef = el; }}
              type="button"
              class="secondary compact"
              title={nativeDialogAvailable ? undefined : commonText.browseDesktopOnly}
              disabled={!nativeDialogAvailable || busyAction() !== null || isBrowsing()}
              onClick={() => void handleBrowseDevDir()}
            >
              <FolderOpen size={13} />
              <span>{commonText.browse}</span>
            </button>
            <button
              type="submit"
              class="secondary"
              disabled={!devDirInput().trim() || busyAction() !== null || isBrowsing()}
            >
              {zh.devMountBtn}
            </button>
          </div>
        </form>

        <form class="plugin-path-form" onSubmit={(ev) => void handleInstallPackage(ev)}>
          <label class="plugin-path-label" for="plugin-install-pkg-input">
            <PackagePlus size={14} />
            <span>{zh.installPackageLabel}</span>
          </label>
          <div class="plugin-path-row">
            <input
              ref={(el) => { packagePathInputRef = el; }}
              id="plugin-install-pkg-input"
              type="text"
              placeholder={zh.installPackagePlaceholder}
              value={packagePathInput()}
              onInput={(ev) => setPackagePathInput(ev.currentTarget.value)}
            />
            <button
              ref={(el) => { packageBrowseBtnRef = el; }}
              type="button"
              class="secondary compact"
              title={nativeDialogAvailable ? undefined : commonText.browseDesktopOnly}
              disabled={!nativeDialogAvailable || busyAction() !== null || isBrowsing()}
              onClick={() => void handleBrowsePackage()}
            >
              <FolderOpen size={13} />
              <span>{commonText.browse}</span>
            </button>
            <button
              type="submit"
              class="primary"
              disabled={!packagePathInput().trim() || busyAction() !== null || isBrowsing()}
            >
              {zh.installPackageBtn}
            </button>
          </div>
        </form>
      </div>

      {/* Plugin List & Detail Split */}
      <Show
        when={pluginHost.plugins().length > 0}
        fallback={
          <div class="settings-card plugin-empty-state">
            <Box size={28} />
            <h3>{zh.emptyTitle}</h3>
            <p>{zh.emptyDesc}</p>
          </div>
        }
      >
        <Show
          when={filteredPlugins().length > 0}
          fallback={<div class="settings-card plugin-empty-state"><p>{zh.noMatch}</p></div>}
        >
          <div class="plugin-split-layout">
            <div class="plugin-list-col" role="listbox" aria-label={zh.title}>
              <For each={filteredPlugins()}>
                {(plugin) => {
                  const runtimeErr = () => pluginHost.runtimeErrors()[plugin.id];
                  const isSelected = () => selectedPlugin()?.id === plugin.id;
                  const isBusy = () => busyAction()?.endsWith(`:${plugin.id}`) ?? false;

                  return (
                    <div
                      class="plugin-list-item"
                      classList={{
                        selected: isSelected(),
                        hasError: Boolean(plugin.manifestError || runtimeErr()),
                      }}
                      role="option"
                      aria-selected={isSelected()}
                      tabIndex={0}
                      onClick={() => setSelectedId(plugin.id)}
                      onKeyDown={(ev) => {
                        if (ev.target === ev.currentTarget && (ev.key === "Enter" || ev.key === " ")) {
                          ev.preventDefault();
                          setSelectedId(plugin.id);
                        }
                      }}
                    >
                      <div class="plugin-item-top">
                        <div class="plugin-item-title">
                          <strong>{plugin.name || plugin.id}</strong>
                          <span class="plugin-version">v{plugin.version}</span>
                        </div>
                        <span class={`plugin-status-badge status-${plugin.status}`}>
                          {statusLabel(plugin.status)}
                        </span>
                      </div>

                      <div class="plugin-item-id">{plugin.id}</div>

                      <Show when={plugin.description}>
                        <p class="plugin-item-desc">{plugin.description}</p>
                      </Show>

                      <div class="plugin-item-badges">
                        <span class={`plugin-tag source-${plugin.source}`}>
                          {plugin.source === "dev" ? zh.sourceDev : zh.sourceInstalled}
                        </span>
                        <span class={`plugin-tag ${plugin.trusted ? "trust-ok" : "trust-warn"}`}>
                          {plugin.trusted ? <ShieldCheck size={11} /> : <ShieldAlert size={11} />}
                          <span>{plugin.trusted ? zh.trustVerified : zh.trustUnsigned}</span>
                        </span>
                        <Show when={plugin.manifestError || runtimeErr()}>
                          <span class="plugin-tag tag-error">
                            <AlertTriangle size={11} />
                            <span>{commonText.error}</span>
                          </span>
                        </Show>
                      </div>

                      <div
                        class="plugin-item-actions"
                        onClick={(ev) => ev.stopPropagation()}
                      >
                        <button
                          type="button"
                          class={plugin.status === "enabled" ? "secondary compact" : "primary compact"}
                          disabled={isBusy() || Boolean(plugin.manifestError)}
                          onClick={() => void handleToggleEnable(plugin)}
                        >
                          {plugin.status === "enabled" ? <PowerOff size={12} /> : <Power size={12} />}
                          <span>{plugin.status === "enabled" ? zh.btnDisable : zh.btnEnable}</span>
                        </button>

                        <Show when={plugin.status === "enabled"}>
                          <button
                            type="button"
                            class="secondary compact"
                            disabled={isBusy()}
                            onClick={() => void handleReload(plugin)}
                          >
                            <RefreshCw size={12} />
                            <span>{zh.btnReload}</span>
                          </button>
                        </Show>

                        <Show
                          when={plugin.source === "dev"}
                          fallback={
                            <Show when={plugin.status !== "uninstalled"}>
                              <button
                                type="button"
                                class="secondary compact"
                                disabled={isBusy()}
                                onClick={() => void handleUninstall(plugin)}
                              >
                                <Unplug size={12} />
                                <span>{zh.btnUninstall}</span>
                              </button>
                            </Show>
                          }
                        >
                          <button
                            type="button"
                            class="secondary compact"
                            disabled={isBusy()}
                            onClick={() => void handleUnmount(plugin)}
                          >
                            <Unplug size={12} />
                            <span>{zh.btnUnmount}</span>
                          </button>
                        </Show>

                        <button
                          type="button"
                          class="secondary compact danger"
                          disabled={isBusy()}
                          onClick={() => void handlePurge(plugin)}
                        >
                          <Trash2 size={12} />
                          <span>{zh.btnPurge}</span>
                        </button>
                      </div>
                    </div>
                  );
                }}
              </For>
            </div>

            <div class="plugin-detail-col">
              <Show
                when={selectedPlugin()}
                fallback={<div class="settings-card plugin-empty-state"><p>{zh.detailSelectHint}</p></div>}
              >
                {(plugin) => {
                  const runtimeErr = () => pluginHost.runtimeErrors()[plugin().id];
                  return (
                    <div class="settings-card plugin-detail-card">
                      <div class="plugin-detail-head">
                        <div>
                          <h3>{plugin().name || plugin().id}</h3>
                          <div class="plugin-detail-sub">
                            <code>{plugin().id}</code>
                            <span>·</span>
                            <span>v{plugin().version}</span>
                            <span>·</span>
                            <span>{zh.detailApiVersion} {plugin().apiVersion}</span>
                          </div>
                        </div>
                        <Show when={selectedViews().length > 0}>
                          <div class="plugin-detail-view-btns">
                            <For each={selectedViews()}>
                              {(v) => (
                                <button
                                  type="button"
                                  class="secondary compact"
                                  onClick={() => pluginHost.openPluginView(v.key)}
                                >
                                  <ExternalLink size={12} />
                                  <span>{zh.btnOpenView(v.title)}</span>
                                </button>
                              )}
                            </For>
                          </div>
                        </Show>
                      </div>

                      <Show when={plugin().manifestError}>
                        <div class="settings-banner error">
                          <span>
                            <strong>{zh.detailManifestError}：</strong>
                            {plugin().manifestError}
                          </span>
                        </div>
                      </Show>

                      <Show when={runtimeErr()}>
                        <div class="settings-banner error">
                          <span>
                            <strong>{zh.detailRuntimeError}：</strong>
                            {runtimeErr()}
                          </span>
                        </div>
                      </Show>

                      <div class="plugin-detail-meta-grid">
                        <div class="plugin-meta-row">
                          <span class="plugin-meta-label">{zh.detailRootPath}</span>
                          <code class="plugin-meta-path">{plugin().rootPath}</code>
                        </div>
                        <div class="plugin-meta-row">
                          <span class="plugin-meta-label">{zh.permissionsLabel}</span>
                          <div class="plugin-perm-chips">
                            <Show
                              when={plugin().permissions.length > 0}
                              fallback={<span class="plugin-perm-none">{zh.noPermissions}</span>}
                            >
                              <For each={plugin().permissions}>
                                {(perm) => {
                                  const granted = () => plugin().grantedPermissions.includes(perm);
                                  return (
                                    <span class={`plugin-perm-chip ${granted() ? "granted" : "pending"}`}>
                                      <Show when={granted()}>
                                        <CheckCircle2 size={11} />
                                      </Show>
                                      <code>{perm}</code>
                                    </span>
                                  );
                                }}
                              </For>
                            </Show>
                          </div>
                        </div>
                      </div>

                      {/* Custom Plugin settings.panel Slot */}
                      <Show when={hasCustomSettingsPanel()}>
                        <div class="plugin-detail-block">
                          <div class="plugin-detail-block-title">
                            <Sliders size={14} />
                            <span>{zh.detailCustomPanelTitle}</span>
                          </div>
                          <SlotHost
                            slotId="settings.panel"
                            pluginId={plugin().id}
                            class="plugin-settings-panel-host"
                          />
                        </div>
                      </Show>

                      {/* Generic Schema-Driven Form */}
                      <Show when={schemaEntries().length > 0}>
                        <Show
                          when={!hasCustomSettingsPanel()}
                          fallback={
                            <details class="plugin-schema-details">
                              <summary>{zh.detailSchemaRawTitle}</summary>
                              <div class="plugin-schema-form">
                                <For each={schemaEntries()}>
                                  {([key, prop]) => renderSchemaField(plugin().id, key, prop)}
                                </For>
                              </div>
                            </details>
                          }
                        >
                          <div class="plugin-detail-block">
                            <div class="plugin-detail-block-title">
                              <Sliders size={14} />
                              <span>{zh.detailSchemaTitle}</span>
                            </div>
                            <Show when={plugin().status !== "enabled"}>
                              <p class="plugin-schema-hint">{zh.detailEnableToConfigure}</p>
                            </Show>
                            <Show
                              when={!loadingSettings()}
                              fallback={<p class="plugin-schema-hint">…</p>}
                            >
                              <div class="plugin-schema-form">
                                <For each={schemaEntries()}>
                                  {([key, prop]) => renderSchemaField(plugin().id, key, prop)}
                                </For>
                              </div>
                            </Show>
                          </div>
                        </Show>
                      </Show>

                      <Show when={!hasCustomSettingsPanel() && schemaEntries().length === 0}>
                        <p class="plugin-schema-hint">{zh.detailNoSettings}</p>
                      </Show>
                    </div>
                  );
                }}
              </Show>
            </div>
          </div>
        </Show>
      </Show>
    </section>
  );
}
