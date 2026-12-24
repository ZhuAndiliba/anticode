import {
  AlertTriangle,
  ArrowUpCircle,
  Box,
  Check,
  CheckCircle2,
  Compass,
  Download,
  ExternalLink,
  FolderOpen,
  Globe,
  Lock,
  PackagePlus,
  Power,
  PowerOff,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  Sliders,
  Trash2,
  Unplug,
  Upload,
  X,
} from "lucide-solid";
import {
  For,
  Show,
  createEffect,
  createMemo,
  createSignal,
  onCleanup,
  onMount,
  type JSX,
} from "solid-js";
import { isNativeDialogAvailable, pickLocalDirectory, pickLocalFile } from "../lib/nativeDialog";
import { commonText, settingsPluginsTabText as zh } from "../locales/zh-CN";
import { comparePluginSemver } from "../plugins/core";
import { pluginEventBus } from "../plugins/events";
import { pluginHost } from "../plugins/host";
import { SlotHost } from "../plugins/SlotHost";
import type {
  InstalledPluginInfo,
  PluginPackagePreview,
  PluginRegistryFetchResult,
  PluginSettingsSchemaProperty,
  RegistryReleaseEntry,
  ResolvedRegistryPlugin,
} from "../plugins/types";
import { askConfirm } from "./ConfirmDialog";
import { CustomSelect, type SelectOption } from "./CustomSelect";
import { Button, ICON_SIZE } from "./ui";
import "./SettingsPluginsTab.css";

export type SettingsPluginsTabProps = {
  searchQuery?: string;
};

type PluginSubTab = "installed" | "discover";

type PendingInstall =
  | {
      kind: "remote";
      id: string;
      name: string;
      version: string;
      fromVersion: string | null;
      description: string | null;
      notes: string;
      permissions: readonly string[];
      existingDeclaredPermissions: readonly string[];
      trusted: boolean;
      sourceLabel: string;
      plugin: ResolvedRegistryPlugin;
      release: RegistryReleaseEntry;
    }
  | {
      kind: "local";
      id: string;
      name: string;
      version: string;
      fromVersion: string | null;
      description: string | null;
      notes: string;
      permissions: readonly string[];
      existingDeclaredPermissions: readonly string[];
      trusted: boolean;
      sourceLabel: string;
      packagePath: string;
      preview: PluginPackagePreview;
    };

function formatByteSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function formatIsoTime(iso: string): string {
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return iso;
  try {
    return new Date(ts).toLocaleString("zh-CN", {
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
    });
  } catch {
    return iso;
  }
}

export function SettingsPluginsTab(props: SettingsPluginsTabProps): JSX.Element {
  const [subTab, setSubTab] = createSignal<PluginSubTab>("installed");
  const [devDirInput, setDevDirInput] = createSignal("");
  const [packagePathInput, setPackagePathInput] = createSignal("");
  const [browsingKind, setBrowsingKind] = createSignal<"devDir" | "package" | null>(null);
  const isBrowsing = () => browsingKind() !== null;
  const nativeDialogAvailable = isNativeDialogAvailable();
  const [dropActive, setDropActive] = createSignal(false);

  let alive = true;
  let devDirInputRef: HTMLInputElement | undefined;
  let devDirBrowseBtnRef: HTMLButtonElement | undefined;
  let packagePathInputRef: HTMLInputElement | undefined;
  let packageBrowseBtnRef: HTMLButtonElement | undefined;
  let installDialogRef: HTMLDialogElement | undefined;

  const [selectedId, setSelectedId] = createSignal<string | null>(null);
  const [busyAction, setBusyAction] = createSignal<string | null>(null);
  const [notice, setNotice] = createSignal<{ text: string; tone: "success" | "info" } | null>(null);
  const [error, setError] = createSignal<string | null>(null);

  // Settings values for the currently selected plugin (schema-driven form)
  const [pluginSettings, setPluginSettings] = createSignal<Record<string, unknown>>({});
  const [loadingSettings, setLoadingSettings] = createSignal(false);
  const [savingKey, setSavingKey] = createSignal<string | null>(null);
  const [savingPerm, setSavingPerm] = createSignal<string | null>(null);

  // Remote plugin registry state
  const [registry, setRegistry] = createSignal<PluginRegistryFetchResult | null>(null);
  const [registryLoading, setRegistryLoading] = createSignal(false);
  const [registryError, setRegistryError] = createSignal<string | null>(null);
  const [registryUrl, setRegistryUrl] = createSignal("");
  const [registryUrlInput, setRegistryUrlInput] = createSignal("");
  const [sourceEditorOpen, setSourceEditorOpen] = createSignal(false);

  // Permission & trust confirmation modal state
  const [pendingInstall, setPendingInstall] = createSignal<PendingInstall | null>(null);
  const [pendingPermissions, setPendingPermissions] = createSignal<string[]>([]);
  const [installModalBusy, setInstallModalBusy] = createSignal(false);
  const [installModalError, setInstallModalError] = createSignal<string | null>(null);

  const installedById = createMemo(() => {
    const map = new Map<string, InstalledPluginInfo>();
    for (const p of pluginHost.plugins()) {
      map.set(p.id, p);
    }
    return map;
  });

  const registryById = createMemo(() => {
    const map = new Map<string, ResolvedRegistryPlugin>();
    for (const item of registry()?.plugins ?? []) {
      map.set(item.id, item);
    }
    return map;
  });

  const getAvailableUpgrade = (plugin: InstalledPluginInfo): RegistryReleaseEntry | null => {
    if (plugin.source !== "installed" || plugin.status === "uninstalled") return null;
    const remote = registryById().get(plugin.id);
    const compatible = remote?.compatibleRelease;
    if (!compatible) return null;
    const cmp = comparePluginSemver(compatible.version, plugin.version);
    return cmp !== null && cmp > 0 ? compatible : null;
  };

  const availableUpgradeCount = createMemo(() => {
    let count = 0;
    for (const p of pluginHost.plugins()) {
      if (getAvailableUpgrade(p)) count += 1;
    }
    return count;
  });

  const filteredPlugins = createMemo(() => {
    const q = (props.searchQuery ?? "").trim().toLowerCase();
    const list = pluginHost.plugins();
    if (!q) return list;
    return list.filter((p) => {
      const hay = `${p.name} ${p.id} ${p.description ?? ""} ${p.category ?? ""} ${p.permissions.join(" ")}`.toLowerCase();
      return hay.includes(q);
    });
  });

  const filteredDiscoverPlugins = createMemo(() => {
    const q = (props.searchQuery ?? "").trim().toLowerCase();
    const list = registry()?.plugins ?? [];
    if (!q) return list;
    return list.filter((p) => {
      const hay = `${p.name} ${p.id} ${p.description ?? ""} ${p.category ?? ""} ${p.publisher ?? ""} ${p.permissions.join(" ")}`.toLowerCase();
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

  // Open/close native <dialog> when pendingInstall changes
  createEffect(() => {
    const pending = pendingInstall();
    const dlg = installDialogRef;
    if (!dlg) return;
    if (pending && !dlg.open) {
      dlg.showModal();
    } else if (!pending && dlg.open) {
      dlg.close();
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

  async function loadRegistry(customUrl?: string | null, silent = false) {
    setRegistryLoading(true);
    if (!silent) {
      setRegistryError(null);
    }
    try {
      const result = await pluginHost.fetchRegistry(customUrl);
      if (!alive) return;
      setRegistry(result);
      setRegistryUrl(result.registryUrl);
      setRegistryUrlInput(result.registryUrl);
      setRegistryError(null);
    } catch (err) {
      if (!alive) return;
      setRegistryError(zh.errorAction("拉取插件目录", err));
    } finally {
      if (alive) {
        setRegistryLoading(false);
      }
    }
  }

  onMount(() => {
    void pluginHost
      .getRegistryUrl()
      .then((url) => {
        if (!alive) return;
        setRegistryUrl(url);
        setRegistryUrlInput(url);
      })
      .catch(() => {});

    // Silently prefetch catalog in background so installed plugins show update badges automatically
    void loadRegistry(null, true);

    const onDragState = (ev: Event) => {
      const detail = (ev as CustomEvent<{ active?: boolean }>).detail;
      setDropActive(Boolean(detail?.active));
    };
    const onPackageDrop = (ev: Event) => {
      const detail = (ev as CustomEvent<{ path?: string }>).detail;
      if (detail?.path) {
        setPackagePathInput(detail.path);
        void inspectAndConfirmLocalPackage(detail.path);
      }
    };
    document.addEventListener("anticode:plugin-package-drag", onDragState);
    document.addEventListener("anticode:plugin-package-drop", onPackageDrop);

    onCleanup(() => {
      alive = false;
      document.removeEventListener("anticode:plugin-package-drag", onDragState);
      document.removeEventListener("anticode:plugin-package-drop", onPackageDrop);
    });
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

  function initialPermissionsForInstall(
    declared: readonly string[],
    installed: InstalledPluginInfo | null,
  ): string[] {
    if (!installed) return [...declared];
    const prevDeclared = new Set(installed.permissions);
    const prevGranted = new Set(installed.grantedPermissions);
    return declared.filter((perm) => !prevDeclared.has(perm) || prevGranted.has(perm));
  }

  function openRemoteInstallConfirm(
    plugin: ResolvedRegistryPlugin,
    release: RegistryReleaseEntry,
  ) {
    const existing = installedById().get(plugin.id) ?? null;
    const isUpgrade = Boolean(existing && existing.status !== "uninstalled");
    const declared = release.permissions.length > 0 ? release.permissions : plugin.permissions;

    setInstallModalError(null);
    setPendingPermissions(initialPermissionsForInstall(declared, existing));
    setPendingInstall({
      kind: "remote",
      id: plugin.id,
      name: plugin.name || plugin.id,
      version: release.version,
      fromVersion: isUpgrade ? existing?.version ?? null : null,
      description: plugin.description ?? null,
      notes: release.notes || "",
      permissions: declared,
      existingDeclaredPermissions: existing?.permissions ?? [],
      trusted: Boolean(release.signature && release.signature.trim().length > 0),
      sourceLabel: zh.confirmInstallSourceRemote(release.url),
      plugin,
      release,
    });
  }

  async function inspectAndConfirmLocalPackage(pkgPath: string) {
    const trimmed = pkgPath.trim();
    if (!trimmed) return;
    await runAction("inspect-pkg", zh.installPackageBtn, async () => {
      const preview = await pluginHost.inspectPackage(trimmed);
      if (!alive) return;
      const existing = installedById().get(preview.id) ?? null;
      const isUpgrade = Boolean(existing && existing.status !== "uninstalled");

      setInstallModalError(null);
      setPendingPermissions(initialPermissionsForInstall(preview.permissions, existing));
      setPendingInstall({
        kind: "local",
        id: preview.id,
        name: preview.name || preview.id,
        version: preview.version,
        fromVersion: isUpgrade ? existing?.version ?? preview.installedVersion ?? null : null,
        description: preview.description ?? null,
        notes: "",
        permissions: preview.permissions,
        existingDeclaredPermissions: existing?.permissions ?? [],
        trusted: preview.trusted,
        sourceLabel: zh.confirmInstallSourceLocal(trimmed),
        packagePath: trimmed,
        preview,
      });
    });
  }

  function closeInstallModal() {
    if (installModalBusy()) return;
    setPendingInstall(null);
    setInstallModalError(null);
  }

  function togglePendingPermission(perm: string) {
    setPendingPermissions((prev) =>
      prev.includes(perm) ? prev.filter((p) => p !== perm) : [...prev, perm],
    );
  }

  async function confirmPendingInstall() {
    const pending = pendingInstall();
    if (!pending || installModalBusy()) return;

    setInstallModalBusy(true);
    setInstallModalError(null);
    setError(null);
    setNotice(null);

    try {
      const granted = pendingPermissions();
      let info: InstalledPluginInfo;
      if (pending.kind === "remote") {
        info = await pluginHost.installRemotePlugin({
          url: pending.release.url,
          expectedId: pending.plugin.id,
          expectedVersion: pending.release.version,
          expectedSha256: pending.release.sha256,
          signature: pending.release.signature ?? null,
          requireTrusted: pending.trusted,
          grantedPermissions: granted,
        });
      } else {
        info = await pluginHost.installPackage(pending.packagePath, granted);
        setPackagePathInput("");
      }

      if (!alive) return;
      const wasUpgrade = Boolean(pending.fromVersion);
      setPendingInstall(null);
      setSubTab("installed");
      setSelectedId(info.id);
      setNotice({
        text: wasUpgrade
          ? zh.noticeUpgraded(info.name || info.id, info.version)
          : zh.noticeInstalled(info.name || info.id),
        tone: "success",
      });
    } catch (err) {
      if (!alive) return;
      setInstallModalError(zh.errorAction(pending.fromVersion ? "升级插件" : "安装插件", err));
    } finally {
      if (alive) {
        setInstallModalBusy(false);
      }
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
    await inspectAndConfirmLocalPackage(pkg);
  }

  async function handleSaveRegistryUrl(ev: Event) {
    ev.preventDefault();
    if (registryLoading()) return;
    const nextUrl = registryUrlInput().trim();
    setRegistryError(null);
    setNotice(null);
    try {
      const saved = await pluginHost.setRegistryUrl(nextUrl || null);
      if (!alive) return;
      setRegistryUrl(saved);
      setRegistryUrlInput(saved);
      await loadRegistry(saved);
      setNotice({ text: zh.noticeRegistrySaved, tone: "success" });
    } catch (err) {
      if (!alive) return;
      setRegistryError(zh.errorAction("保存插件源", err));
    }
  }

  async function handleResetRegistryUrl() {
    if (registryLoading()) return;
    setRegistryError(null);
    setNotice(null);
    try {
      const defaultUrl = await pluginHost.setRegistryUrl(null);
      if (!alive) return;
      setRegistryUrl(defaultUrl);
      setRegistryUrlInput(defaultUrl);
      await loadRegistry(defaultUrl);
      setNotice({ text: zh.noticeRegistrySaved, tone: "success" });
    } catch (err) {
      if (!alive) return;
      setRegistryError(zh.errorAction("恢复默认插件源", err));
    }
  }

  async function handleTogglePermission(plugin: InstalledPluginInfo, perm: string) {
    if (savingPerm() !== null || busyAction() !== null) return;
    setSavingPerm(perm);
    setError(null);
    setNotice(null);
    try {
      const has = plugin.grantedPermissions.includes(perm);
      const next = has
        ? plugin.grantedPermissions.filter((p) => p !== perm)
        : [...plugin.grantedPermissions, perm];
      const updated = await pluginHost.setPluginPermissions(plugin.id, next);
      if (!alive) return;
      setNotice({ text: zh.noticePermissionsUpdated(updated.name || updated.id), tone: "success" });
    } catch (err) {
      if (!alive) return;
      setError(zh.errorAction("更新插件权限", err));
    } finally {
      if (alive) {
        setSavingPerm(null);
      }
    }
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
    const enumOptions: SelectOption[] = (prop.enum ?? []).map((opt, idx) => ({
      value: String(opt),
      label: prop.enumLabels?.[idx] ?? String(opt),
    }));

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
                <CustomSelect
                  id={`plugin-setting-${pluginId}-${key}`}
                  class="plugin-schema-select"
                  size="md"
                  surface="input"
                  ariaLabel={prop.title || key}
                  value={String(currentValue() ?? "")}
                  options={enumOptions}
                  disabled={isBusy()}
                  onChange={(raw) => {
                    const matched = prop.enum?.find((item) => String(item) === raw);
                    void updateSchemaSetting(pluginId, key, matched !== undefined ? matched : raw);
                  }}
                />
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
    <section
      class="settings-section plugin-settings-section"
      classList={{ "is-drop-active": dropActive() }}
      data-plugin-dropzone="true"
    >
      <div class="settings-section-head">
        <div>
          <h2>{zh.title}</h2>
          <p>{zh.subtitle}</p>
        </div>
      </div>

      <Show when={dropActive()}>
        <div class="plugin-drop-overlay" role="status">
          <Upload size={16} />
          <span>{zh.dropHint}</span>
        </div>
      </Show>

      {/* Sub-tab Switcher & Contextual Actions */}
      <div class="plugin-subnav-bar">
        <div class="plugin-subnav-tabs" role="tablist" aria-label={zh.title}>
          <button
            type="button"
            role="tab"
            class="plugin-subnav-tab"
            classList={{ active: subTab() === "installed" }}
            aria-selected={subTab() === "installed"}
            onClick={() => setSubTab("installed")}
          >
            <Box size={14} />
            <span>{zh.tabInstalled}</span>
            <span class="plugin-subnav-count">{pluginHost.plugins().length}</span>
            <Show when={availableUpgradeCount() > 0}>
              <span class="plugin-subnav-update-dot">+{availableUpgradeCount()}</span>
            </Show>
          </button>

          <button
            type="button"
            role="tab"
            class="plugin-subnav-tab"
            classList={{ active: subTab() === "discover" }}
            aria-selected={subTab() === "discover"}
            onClick={() => {
              setSubTab("discover");
              if (!registry() && !registryLoading()) {
                void loadRegistry();
              }
            }}
          >
            <Compass size={14} />
            <span>{zh.tabDiscover}</span>
            <Show when={registry()}>
              {(reg) => <span class="plugin-subnav-count">{reg().plugins.length}</span>}
            </Show>
          </button>
        </div>

        <div class="plugin-subnav-actions">
          <Show
            when={subTab() === "installed"}
            fallback={
              <>
                <button
                  type="button"
                  class="secondary compact"
                  onClick={() => setSourceEditorOpen((prev) => !prev)}
                >
                  <Globe size={13} />
                  <span>{zh.discoverSourceBtn}</span>
                </button>
                <button
                  type="button"
                  class="secondary compact"
                  disabled={registryLoading()}
                  onClick={() => void loadRegistry()}
                >
                  <RefreshCw size={13} classList={{ spin: registryLoading() }} />
                  <span>{zh.discoverRefresh}</span>
                </button>
              </>
            }
          >
            <button
              type="button"
              class="secondary compact"
              disabled={pluginHost.loading() || busyAction() !== null}
              onClick={() =>
                void runAction("refresh", zh.refresh, async () => {
                  await pluginHost.refresh();
                })
              }
            >
              <RefreshCw size={13} classList={{ spin: pluginHost.loading() }} />
              <span>{zh.refresh}</span>
            </button>
          </Show>
        </div>
      </div>

      <Show when={error()}>
        <div class="settings-banner error" role="alert">
          <span>{error()}</span>
          <button
            type="button"
            class="icon"
            aria-label={commonText.dismissNotice}
            onClick={() => setError(null)}
          >
            <X size={14} />
          </button>
        </div>
      </Show>

      <Show when={notice()}>
        {(n) => (
          <div class={`settings-banner ${n().tone}`}>
            <span>{n().text}</span>
            <button
              type="button"
              class="icon"
              aria-label={commonText.dismissNotice}
              onClick={() => setNotice(null)}
            >
              <X size={14} />
            </button>
          </div>
        )}
      </Show>

      {/* ==================== TAB 1: INSTALLED ==================== */}
      <Show when={subTab() === "installed"}>
        <details class="plugin-install-details" open={pluginHost.plugins().length === 0}>
          <summary class="plugin-install-summary">
            <PackagePlus size={14} />
            <span>{zh.localInstallToggle}</span>
          </summary>

          <div class="plugin-install-card">
            <form class="plugin-path-form" onSubmit={(ev) => void handleInstallPackage(ev)}>
              <label class="plugin-path-label" for="plugin-install-pkg-input">
                <PackagePlus size={14} />
                <span>{zh.installPackageLabel}</span>
              </label>
              <div class="plugin-path-row">
                <input
                  ref={(el) => {
                    packagePathInputRef = el;
                  }}
                  id="plugin-install-pkg-input"
                  type="text"
                  placeholder={zh.installPackagePlaceholder}
                  value={packagePathInput()}
                  onInput={(ev) => setPackagePathInput(ev.currentTarget.value)}
                />
                <button
                  ref={(el) => {
                    packageBrowseBtnRef = el;
                  }}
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

            <form class="plugin-path-form" onSubmit={(ev) => void handleDevMount(ev)}>
              <label class="plugin-path-label" for="plugin-dev-mount-input">
                <FolderOpen size={14} />
                <span>{zh.devMountLabel}</span>
              </label>
              <div class="plugin-path-row">
                <input
                  ref={(el) => {
                    devDirInputRef = el;
                  }}
                  id="plugin-dev-mount-input"
                  type="text"
                  placeholder={zh.devMountPlaceholder}
                  value={devDirInput()}
                  onInput={(ev) => setDevDirInput(ev.currentTarget.value)}
                />
                <button
                  ref={(el) => {
                    devDirBrowseBtnRef = el;
                  }}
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
          </div>
        </details>

        <Show
          when={pluginHost.plugins().length > 0}
          fallback={
            <div class="settings-card plugin-empty-state">
              <Box size={28} />
              <h3>{zh.emptyTitle}</h3>
              <p>{zh.emptyDesc}</p>
              <button
                type="button"
                class="primary compact"
                onClick={() => {
                  setSubTab("discover");
                  if (!registry() && !registryLoading()) {
                    void loadRegistry();
                  }
                }}
              >
                <Compass size={13} />
                <span>{zh.emptyGoDiscover}</span>
              </button>
            </div>
          }
        >
          <Show
            when={filteredPlugins().length > 0}
            fallback={
              <div class="settings-card plugin-empty-state">
                <p>{zh.noMatch}</p>
              </div>
            }
          >
            <div class="plugin-split-layout">
              <div class="plugin-list-col" role="listbox" aria-label={zh.title}>
                <For each={filteredPlugins()}>
                  {(plugin) => {
                    const runtimeErr = () => pluginHost.runtimeErrors()[plugin.id];
                    const isSelected = () => selectedPlugin()?.id === plugin.id;
                    const isBusy = () => busyAction()?.endsWith(`:${plugin.id}`) ?? false;
                    const upgradeRel = () => getAvailableUpgrade(plugin);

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
                          <Show when={upgradeRel()}>
                            {(rel) => (
                              <span class="plugin-tag tag-update">
                                <ArrowUpCircle size={11} />
                                <span>{zh.updateAvailableBadge(rel().version)}</span>
                              </span>
                            )}
                          </Show>
                          <Show when={plugin.manifestError || runtimeErr()}>
                            <span class="plugin-tag tag-error">
                              <AlertTriangle size={11} />
                              <span>{commonText.error}</span>
                            </span>
                          </Show>
                        </div>

                        <div class="plugin-item-actions" onClick={(ev) => ev.stopPropagation()}>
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

                          <Button
                            variant="danger"
                            size="md"
                            disabled={isBusy()}
                            onClick={() => void handlePurge(plugin)}
                          >
                            <Trash2 size={ICON_SIZE.xs} />
                            <span>{zh.btnPurge}</span>
                          </Button>
                        </div>
                      </div>
                    );
                  }}
                </For>
              </div>

              <div class="plugin-detail-col">
                <Show
                  when={selectedPlugin()}
                  fallback={
                    <div class="settings-card plugin-empty-state">
                      <p>{zh.detailSelectHint}</p>
                    </div>
                  }
                >
                  {(plugin) => {
                    const runtimeErr = () => pluginHost.runtimeErrors()[plugin().id];
                    const upgradeRel = () => getAvailableUpgrade(plugin());
                    const remoteEntry = () => registryById().get(plugin().id) ?? null;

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
                              <span>
                                {zh.detailApiVersion} {plugin().apiVersion}
                              </span>
                            </div>
                          </div>

                          <div class="plugin-detail-view-btns">
                            <Show when={upgradeRel() && remoteEntry()}>
                              <button
                                type="button"
                                class="primary compact"
                                onClick={() => {
                                  const rel = upgradeRel();
                                  const rem = remoteEntry();
                                  if (rel && rem) openRemoteInstallConfirm(rem, rel);
                                }}
                              >
                                <ArrowUpCircle size={12} />
                                <span>{zh.btnUpgradeTo(upgradeRel()!.version)}</span>
                              </button>
                            </Show>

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
                            <Show
                              when={plugin().permissions.length > 0}
                              fallback={<span class="plugin-perm-none">{zh.noPermissions}</span>}
                            >
                              <div class="plugin-perm-list">
                                <For each={plugin().permissions}>
                                  {(perm) => {
                                    const granted = () =>
                                      plugin().grantedPermissions.includes(perm);
                                    const meta = zh.permLabels[perm];
                                    const isToggling = () => savingPerm() === perm;

                                    return (
                                      <div class="plugin-perm-toggle-row">
                                        <div class="plugin-perm-toggle-meta">
                                          <div class="plugin-perm-toggle-head">
                                            <strong>{meta?.title ?? perm}</strong>
                                            <code>{perm}</code>
                                          </div>
                                          <Show when={meta?.desc}>
                                            <span class="plugin-perm-toggle-desc">{meta.desc}</span>
                                          </Show>
                                        </div>
                                        <button
                                          type="button"
                                          class="plugin-perm-state-btn"
                                          classList={{ granted: granted() }}
                                          aria-pressed={granted()}
                                          disabled={
                                            savingPerm() !== null ||
                                            busyAction() !== null ||
                                            plugin().status === "uninstalled"
                                          }
                                          onClick={() => void handleTogglePermission(plugin(), perm)}
                                        >
                                          {granted() ? (
                                            <CheckCircle2 size={12} />
                                          ) : (
                                            <Lock size={12} />
                                          )}
                                          <span>
                                            {isToggling()
                                              ? "…"
                                              : granted()
                                                ? zh.permGranted
                                                : zh.permRevoked}
                                          </span>
                                        </button>
                                      </div>
                                    );
                                  }}
                                </For>
                              </div>
                              <p class="plugin-schema-hint">{zh.permissionsHint}</p>
                            </Show>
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
      </Show>

      {/* ==================== TAB 2: DISCOVER ==================== */}
      <Show when={subTab() === "discover"}>
        <Show when={sourceEditorOpen()}>
          <form
            class="settings-card plugin-source-card"
            onSubmit={(ev) => void handleSaveRegistryUrl(ev)}
          >
            <label class="plugin-path-label" for="plugin-registry-url-input">
              <Globe size={14} />
              <span>{zh.discoverSourceLabel}</span>
            </label>
            <div class="plugin-path-row">
              <input
                id="plugin-registry-url-input"
                type="url"
                placeholder={zh.discoverSourcePlaceholder}
                value={registryUrlInput()}
                onInput={(ev) => setRegistryUrlInput(ev.currentTarget.value)}
              />
              <button type="submit" class="primary compact" disabled={registryLoading()}>
                {zh.discoverSourceSave}
              </button>
              <button
                type="button"
                class="secondary compact"
                disabled={registryLoading()}
                onClick={() => void handleResetRegistryUrl()}
              >
                {zh.discoverSourceReset}
              </button>
            </div>
          </form>
        </Show>

        <Show when={registryError()}>
          <div class="settings-banner error" role="alert">
            <span>{registryError()}</span>
            <button
              type="button"
              class="icon"
              aria-label={commonText.dismissNotice}
              onClick={() => setRegistryError(null)}
            >
              <X size={14} />
            </button>
          </div>
        </Show>

        <Show when={registry()?.fromCache && registry()?.staleError}>
          <div class="settings-banner info">
            <span>{zh.discoverOfflineCache(registry()!.staleError!)}</span>
          </div>
        </Show>

        <Show when={registry()}>
          {(reg) => (
            <div class="plugin-discover-meta">
              <span>{zh.discoverUpdatedAt(formatIsoTime(reg().updatedAt))}</span>
              <code>{registryUrl() || reg().registryUrl}</code>
            </div>
          )}
        </Show>

        <Show
          when={!registryLoading() || registry() !== null}
          fallback={
            <div class="settings-card plugin-empty-state">
              <RefreshCw size={22} class="spin" />
              <p>{zh.discoverLoading}</p>
            </div>
          }
        >
          <Show
            when={(registry()?.plugins.length ?? 0) > 0}
            fallback={
              <div class="settings-card plugin-empty-state">
                <Compass size={28} />
                <h3>{zh.discoverEmptyTitle}</h3>
                <p>{zh.discoverEmptyDesc}</p>
              </div>
            }
          >
            <Show
              when={filteredDiscoverPlugins().length > 0}
              fallback={
                <div class="settings-card plugin-empty-state">
                  <p>{zh.noMatch}</p>
                </div>
              }
            >
              <div class="plugin-discover-grid">
                <For each={filteredDiscoverPlugins()}>
                  {(item) => {
                    const compatible = () => item.compatibleRelease ?? null;
                    const installed = () => installedById().get(item.id) ?? null;
                    const activeInstalled = () => {
                      const inst = installed();
                      return inst && inst.status !== "uninstalled" ? inst : null;
                    };
                    const isUpgrade = () => {
                      const inst = activeInstalled();
                      const rel = compatible();
                      if (!inst || inst.source !== "installed" || !rel) return false;
                      const cmp = comparePluginSemver(rel.version, inst.version);
                      return cmp !== null && cmp > 0;
                    };
                    const hasSignature = () => Boolean(compatible()?.signature?.trim());
                    const perms = () =>
                      (compatible()?.permissions.length ? compatible()!.permissions : item.permissions);

                    return (
                      <article class="settings-card plugin-discover-card">
                        <div class="plugin-discover-card-body">
                          <div class="plugin-discover-card-head">
                            <div>
                              <h3>{item.name || item.id}</h3>
                              <div class="plugin-item-id">{item.id}</div>
                            </div>
                            <span class="plugin-version">
                              v{compatible()?.version ?? item.latest}
                            </span>
                          </div>

                          <Show when={item.description}>
                            <p class="plugin-item-desc">{item.description}</p>
                          </Show>

                          <div class="plugin-item-badges">
                            <span class={`plugin-tag ${hasSignature() ? "trust-ok" : "trust-warn"}`}>
                              {hasSignature() ? (
                                <ShieldCheck size={11} />
                              ) : (
                                <ShieldAlert size={11} />
                              )}
                              <span>
                                {hasSignature() ? zh.discoverSignedTag : zh.discoverUnsignedTag}
                              </span>
                            </span>
                            <Show when={item.category}>
                              <span class="plugin-tag">{item.category}</span>
                            </Show>
                            <Show when={compatible()?.minHostVersion}>
                              {(minVer) => (
                                <span class="plugin-tag">{zh.discoverMinHost(minVer())}</span>
                              )}
                            </Show>
                          </div>

                          <Show when={compatible()?.notes}>
                            {(notes) => <p class="plugin-discover-notes">{notes()}</p>}
                          </Show>

                          <Show when={perms().length > 0}>
                            <div class="plugin-perm-chips">
                              <For each={perms()}>
                                {(perm) => (
                                  <span class="plugin-perm-chip">
                                    <code>{perm}</code>
                                  </span>
                                )}
                              </For>
                            </div>
                          </Show>
                        </div>

                        <div class="plugin-discover-card-foot">
                          <div class="plugin-discover-foot-meta">
                            <Show when={compatible()}>
                              {(rel) => <span>{formatByteSize(rel().size)}</span>}
                            </Show>
                            <Show when={item.publisher}>
                              {(pub) => <span>· {pub()}</span>}
                            </Show>
                          </div>

                          <Show
                            when={compatible()}
                            fallback={
                              <button
                                type="button"
                                class="secondary compact"
                                disabled
                                title={zh.discoverIncompatibleHint(
                                  registry()?.hostVersion ?? "",
                                  item.releases[0]?.minHostVersion,
                                )}
                              >
                                {zh.discoverIncompatibleBtn}
                              </button>
                            }
                          >
                            {(rel) => (
                              <Show
                                when={activeInstalled()}
                                fallback={
                                  <button
                                    type="button"
                                    class="primary compact"
                                    onClick={() => openRemoteInstallConfirm(item, rel())}
                                  >
                                    <Download size={12} />
                                    <span>{zh.discoverInstallBtn(rel().version)}</span>
                                  </button>
                                }
                              >
                                {(inst) => (
                                  <Show
                                    when={inst().source !== "dev"}
                                    fallback={
                                      <button
                                        type="button"
                                        class="secondary compact"
                                        onClick={() => {
                                          setSelectedId(item.id);
                                          setSubTab("installed");
                                        }}
                                      >
                                        <span>{zh.discoverDevMountedBtn}</span>
                                      </button>
                                    }
                                  >
                                    <Show
                                      when={isUpgrade()}
                                      fallback={
                                        <button
                                          type="button"
                                          class="secondary compact"
                                          onClick={() => {
                                            setSelectedId(item.id);
                                            setSubTab("installed");
                                          }}
                                        >
                                          <Check size={12} />
                                          <span>{zh.discoverInstalledBtn}</span>
                                        </button>
                                      }
                                    >
                                      <button
                                        type="button"
                                        class="primary compact"
                                        onClick={() => openRemoteInstallConfirm(item, rel())}
                                      >
                                        <ArrowUpCircle size={12} />
                                        <span>
                                          {zh.discoverUpgradeBtn(inst().version, rel().version)}
                                        </span>
                                      </button>
                                    </Show>
                                  </Show>
                                )}
                              </Show>
                            )}
                          </Show>
                        </div>
                      </article>
                    );
                  }}
                </For>
              </div>
            </Show>
          </Show>
        </Show>
      </Show>

      {/* ==================== PERMISSION & TRUST CONFIRMATION MODAL ==================== */}
      <dialog
        ref={(el) => {
          installDialogRef = el;
        }}
        class="plugin-install-dialog"
        classList={{ "is-unsigned": Boolean(pendingInstall() && !pendingInstall()!.trusted) }}
        onCancel={(ev) => {
          ev.preventDefault();
          closeInstallModal();
        }}
        onClick={(ev) => {
          if (ev.target === ev.currentTarget) {
            closeInstallModal();
          }
        }}
      >
        <Show when={pendingInstall()}>
          {(pending) => {
            const isUpgrade = () => Boolean(pending().fromVersion);
            const prevDeclaredSet = () => new Set(pending().existingDeclaredPermissions);

            return (
              <div class="plugin-install-dialog-body">
                <div class="plugin-install-dialog-head">
                  <div>
                    <h3>{zh.confirmInstallTitle(isUpgrade())}</h3>
                    <div class="plugin-install-dialog-sub">
                      <strong>{pending().name}</strong>
                      <code>{pending().id}</code>
                      <span>
                        {isUpgrade()
                          ? `v${pending().fromVersion} → v${pending().version}`
                          : `v${pending().version}`}
                      </span>
                    </div>
                  </div>
                  <button
                    type="button"
                    class="ag-confirm-close"
                    aria-label={commonText.close}
                    disabled={installModalBusy()}
                    onClick={closeInstallModal}
                  >
                    <X size={15} />
                  </button>
                </div>

                <div
                  class={`plugin-install-trust-box ${pending().trusted ? "trusted" : "unsigned"}`}
                >
                  {pending().trusted ? <ShieldCheck size={16} /> : <ShieldAlert size={16} />}
                  <span>
                    {pending().trusted
                      ? pending().kind === "remote"
                        ? zh.confirmTrustRemoteSigned
                        : zh.confirmTrustLocalSigned
                      : zh.confirmTrustUnsigned}
                  </span>
                </div>

                <div class="plugin-install-source-line">{pending().sourceLabel}</div>

                <Show when={isUpgrade()}>
                  <p class="plugin-schema-hint">{zh.confirmUpgradePreservesData}</p>
                </Show>

                <Show when={pending().notes}>
                  <p class="plugin-discover-notes">{pending().notes}</p>
                </Show>

                <div class="plugin-install-perms-box">
                  <div class="plugin-install-perms-head">
                    <strong>{zh.confirmPermissionsTitle}</strong>
                    <span>{zh.confirmPermissionsHint}</span>
                  </div>

                  <Show
                    when={pending().permissions.length > 0}
                    fallback={<span class="plugin-perm-none">{zh.noPermissions}</span>}
                  >
                    <For each={pending().permissions}>
                      {(perm) => {
                        const meta = zh.permLabels[perm];
                        const isNew = () => isUpgrade() && !prevDeclaredSet().has(perm);
                        const checked = () => pendingPermissions().includes(perm);

                        return (
                          <label class="plugin-install-perm-item">
                            <input
                              type="checkbox"
                              checked={checked()}
                              disabled={installModalBusy()}
                              onChange={() => togglePendingPermission(perm)}
                            />
                            <div class="plugin-perm-toggle-meta">
                              <div class="plugin-perm-toggle-head">
                                <strong>{meta?.title ?? perm}</strong>
                                <code>{perm}</code>
                                <Show when={isNew()}>
                                  <span class="plugin-install-perm-new">{zh.permNewBadge}</span>
                                </Show>
                              </div>
                              <Show when={meta?.desc}>
                                <span class="plugin-perm-toggle-desc">{meta.desc}</span>
                              </Show>
                            </div>
                          </label>
                        );
                      }}
                    </For>
                  </Show>
                </div>

                <Show when={installModalError()}>
                  <div class="settings-banner error" role="alert">
                    <span>{installModalError()}</span>
                  </div>
                </Show>

                <div class="plugin-install-dialog-actions">
                  <button
                    type="button"
                    class="secondary"
                    disabled={installModalBusy()}
                    onClick={closeInstallModal}
                  >
                    {commonText.cancel}
                  </button>
                  <Button
                    variant={pending().trusted ? "primary" : "danger"}
                    size="lg"
                    disabled={installModalBusy()}
                    onClick={() => void confirmPendingInstall()}
                  >
                    {installModalBusy()
                      ? pending().kind === "remote"
                        ? zh.confirmInstallBusy
                        : zh.confirmLocalBusy
                      : zh.confirmInstallSubmit(isUpgrade(), pending().trusted)}
                  </Button>
                </div>
              </div>
            );
          }}
        </Show>
      </dialog>
    </section>
  );
}
