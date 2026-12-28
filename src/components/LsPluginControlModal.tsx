import {
  AlertTriangle,
  CheckCircle2,
  Download,
  ExternalLink,
  Loader2,
  Power,
  Puzzle,
  RefreshCw,
  Settings2,
  Sparkles,
  Trash2,
  X,
} from "lucide-solid";
import { createEffect, createMemo, createSignal, onCleanup, Show, type JSX } from "solid-js";
import { invoke, localInvoke } from "../lib/backend";
import {
  extractCatalogIdLeaf,
  isSafeExternalAuthUrl,
  matchInstalledPlugin,
  type MarketplaceCustomizationInfo,
  type MarketplaceCustomizationKind,
  type MarketplaceInstallConflict,
} from "../lib/lsMarketplace";
import {
  getAuthProvidersState,
  getCatalogEntryState,
  getHostMarketplaceEpoch,
  getInstalledPlugins,
  getPluginAuthProviders,
  installCustomization,
  invalidateHostPluginState,
  loadAuthProviders,
  loadCatalogEntry,
  loadInstalledPlugins,
  subscribeMarketplaceHost,
} from "../lib/lsMarketplaceStore";
import {
  buildLsPluginUninstallConfirm,
  canToggleLsPlugin,
  canUninstallLsPlugin,
  formatLsPluginToggleNotice,
  formatLsPluginUninstallNotice,
  formatLsPluginVersion,
  resolveLsPluginId,
  type CustomItem,
  type LsPluginActionResult,
} from "../lib/lsPlugins";
import { commonText, lsMarketplaceText as zh } from "../locales/zh-CN";
import { askConfirm } from "./ConfirmDialog";
import { LsPluginAuthSection } from "./LsPluginAuthSection";
import { MarkdownMessage } from "./MarkdownMessage";
import { Badge, Button, ICON_SIZE, IconButton, ModalShell } from "./ui";
import "./LsPluginControlModal.css";

export function isSafePluginLogoUrl(raw: string | null | undefined): boolean {
  return isSafeExternalAuthUrl(raw);
}

export function formatPluginScopeLabel(
  host: string,
  kind: MarketplaceCustomizationKind = "plugin",
): string {
  const cleanHost = host.trim();
  if (!cleanHost || cleanHost === "local") {
    return kind === "skill" ? zh.localScopeSkill : zh.localScopePlugin;
  }
  return zh.remoteScope(cleanHost);
}

export function LsPluginLogo(props: {
  logo?: string;
  kind?: MarketplaceCustomizationKind;
  name?: string;
  size?: "md" | "lg";
}): JSX.Element {
  const [failed, setFailed] = createSignal(false);

  createEffect(() => {
    void props.logo;
    setFailed(false);
  });

  const safeSrc = createMemo(() => {
    const raw = props.logo?.trim();
    if (!raw || failed()) return null;
    return isSafePluginLogoUrl(raw) ? raw : null;
  });

  return (
    <div
      class="ls-plugin-logo"
      classList={{ "is-lg": props.size === "lg" }}
      aria-hidden="true"
    >
      <Show
        when={safeSrc()}
        fallback={
          <Show
            when={props.kind === "skill"}
            fallback={<Puzzle size={props.size === "lg" ? ICON_SIZE.lg : ICON_SIZE.md} />}
          >
            <Sparkles size={props.size === "lg" ? ICON_SIZE.lg : ICON_SIZE.md} />
          </Show>
        }
      >
        {(src) => (
          <img
            src={src()}
            alt={props.name ?? ""}
            loading="lazy"
            onError={() => setFailed(true)}
          />
        )}
      </Show>
    </div>
  );
}

function openExternalLink(url: string): void {
  if (!isSafeExternalAuthUrl(url)) return;
  void localInvoke("open_external_url", { url: url.trim() }).catch(() => {});
}

export type LsPluginConflictModalProps = {
  open: boolean;
  host: string;
  catalogId: string;
  conflict: MarketplaceInstallConflict | null;
  incoming: MarketplaceCustomizationInfo | null;
  existing: CustomItem | null;
  onClose: () => void;
  onReplaced?: () => void;
  onOpenCustomization?: (pluginId: string) => void;
};

export function LsPluginConflictModal(props: LsPluginConflictModalProps): JSX.Element {
  const [replacing, setReplacing] = createSignal(false);
  const [replaceError, setReplaceError] = createSignal<string | null>(null);

  createEffect(() => {
    if (props.open) {
      setReplacing(false);
      setReplaceError(null);
    }
  });

  const envLabel = createMemo(() =>
    formatPluginScopeLabel(props.host, props.incoming?.kind ?? "plugin"),
  );

  const isSkillConflict = createMemo(() => {
    const k = (props.conflict?.kind || props.incoming?.kind || "plugin").trim().toLowerCase();
    return k === "skill";
  });

  const uninstallGuard = createMemo(() => {
    const existing = props.existing;
    if (!existing || isSkillConflict()) return null;
    return canUninstallLsPlugin(existing);
  });

  const canReplace = createMemo(() => Boolean(props.existing && !isSkillConflict() && uninstallGuard()?.allowed));

  async function handleReplace(): Promise<void> {
    const existing = props.existing;
    const host = props.host.trim();
    if (!existing || !host || !canReplace()) return;

    const reqEpoch = getHostMarketplaceEpoch(host);
    let uninstalled = false;
    setReplacing(true);
    setReplaceError(null);
    try {
      const existingId = resolveLsPluginId(existing);
      await invoke<LsPluginActionResult>("uninstall_ls_plugin", {
        host,
        pluginId: existingId,
        path: existing.path || null,
      });
      uninstalled = true;

      const res = await installCustomization(host, props.catalogId);
      if (getHostMarketplaceEpoch(host) !== reqEpoch || props.host.trim() !== host) {
        return;
      }
      if (res.success) {
        props.onReplaced?.();
        props.onClose();
        return;
      }
      void invalidateHostPluginState(host, { syncRemoteSignIns: true });
      setReplaceError(
        zh.conflictReplaceFailed(res.conflict?.message || res.message || commonText.error),
      );
    } catch (err) {
      if (uninstalled) {
        void invalidateHostPluginState(host, { syncRemoteSignIns: true });
      }
      if (getHostMarketplaceEpoch(host) === reqEpoch && props.host.trim() === host) {
        setReplaceError(zh.conflictReplaceFailed(err instanceof Error ? err.message : String(err)));
      }
    } finally {
      if (getHostMarketplaceEpoch(host) === reqEpoch && props.host.trim() === host) {
        setReplacing(false);
      }
    }
  }

  return (
    <ModalShell
      open={Boolean(props.open && props.conflict)}
      onClose={() => {
        if (!replacing()) props.onClose();
      }}
      size="md"
      title={zh.conflictTitle}
      subtitle={zh.conflictSubtitle(envLabel())}
      closeOnBackdrop={!replacing()}
      closeOnEscape={!replacing()}
      footer={
        <>
          <Show when={!canReplace() && props.onOpenCustomization && props.conflict?.installDir}>
            <Button
              size="md"
              variant="secondary"
              onClick={() => {
                const dir = props.conflict?.installDir ?? "";
                props.onClose();
                if (dir) props.onOpenCustomization?.(dir);
              }}
            >
              <Settings2 size={ICON_SIZE.sm} />
              <span>{zh.modalManageInSettings}</span>
            </Button>
          </Show>
          <Button size="md" variant="secondary" disabled={replacing()} onClick={props.onClose}>
            {commonText.cancel}
          </Button>
          <Show when={canReplace()}>
            <Button
              size="md"
              variant="danger"
              loading={replacing()}
              onClick={() => void handleReplace()}
            >
              <RefreshCw size={ICON_SIZE.sm} classList={{ "ls-modal-spin": replacing() }} />
              <span>{replacing() ? zh.conflictReplacingBtn : zh.conflictReplaceBtn}</span>
            </Button>
          </Show>
        </>
      }
    >
      <div class="ls-conflict-body">
        <Show when={props.conflict}>
          {(c) => (
            <>
              <p class="ls-conflict-desc">{zh.conflictDesc(c().installDir)}</p>

              <div class="ls-conflict-compare">
                <div class="ls-conflict-col">
                  <div class="ls-conflict-col-head">
                    <span class="ls-conflict-col-label">{zh.conflictExistingHeading}</span>
                    <Show when={props.existing?.version}>
                      {(ver) => <Badge tone="muted">{formatLsPluginVersion(ver())}</Badge>}
                    </Show>
                  </div>
                  <Show
                    when={props.existing}
                    fallback={
                      <div class="ls-conflict-col-title">
                        {zh.conflictExistingUnknown(c().installDir)}
                      </div>
                    }
                  >
                    {(ex) => (
                      <>
                        <div class="ls-conflict-col-title">{ex().name || resolveLsPluginId(ex())}</div>
                        <Show when={ex().description}>
                          <p class="ls-conflict-col-meta">{ex().description}</p>
                        </Show>
                        <Show when={ex().path}>
                          <code class="ls-conflict-col-path">{ex().path}</code>
                        </Show>
                      </>
                    )}
                  </Show>
                </div>

                <div class="ls-conflict-col is-incoming">
                  <div class="ls-conflict-col-head">
                    <span class="ls-conflict-col-label">{zh.conflictIncomingHeading}</span>
                    <Show when={props.incoming?.version}>
                      {(ver) => <Badge tone="accent">{formatLsPluginVersion(ver())}</Badge>}
                    </Show>
                  </div>
                  <div class="ls-conflict-col-title">
                    {props.incoming?.displayName ||
                      extractCatalogIdLeaf(props.catalogId) ||
                      props.catalogId}
                  </div>
                  <Show when={props.incoming?.description}>
                    <p class="ls-conflict-col-meta">{props.incoming!.description}</p>
                  </Show>
                  <code class="ls-conflict-col-path">{props.catalogId}</code>
                </div>
              </div>

              <Show when={props.existing && uninstallGuard() && !uninstallGuard()!.allowed}>
                <div class="ls-modal-banner is-warn" role="alert">
                  <AlertTriangle size={ICON_SIZE.sm} />
                  <span>{zh.conflictProtectedNotice(uninstallGuard()!.reason || commonText.error)}</span>
                </div>
              </Show>

              <Show when={!props.existing}>
                <div class="ls-modal-banner is-warn" role="status">
                  <AlertTriangle size={ICON_SIZE.sm} />
                  <span>{zh.conflictUnrecognizedNotice}</span>
                </div>
              </Show>

              <Show when={replaceError()}>
                {(err) => (
                  <div class="ls-modal-banner is-error" role="alert">
                    <AlertTriangle size={ICON_SIZE.sm} />
                    <span>{err()}</span>
                  </div>
                )}
              </Show>
            </>
          )}
        </Show>
      </div>
    </ModalShell>
  );
}

export type LsPluginControlModalProps = {
  open: boolean;
  host: string;
  catalogId: string;
  onClose: () => void;
  onOpenCustomization?: (pluginId: string) => void;
  focusAuth?: boolean;
};

export function LsPluginControlModal(props: LsPluginControlModalProps): JSX.Element {
  const [installing, setInstalling] = createSignal(false);
  const [toggling, setToggling] = createSignal(false);
  const [uninstalling, setUninstalling] = createSignal(false);
  const [previewLoading, setPreviewLoading] = createSignal(false);
  const [previewError, setPreviewError] = createSignal<string | null>(null);
  const [actionError, setActionError] = createSignal<string | null>(null);
  const [actionNotice, setActionNotice] = createSignal<string | null>(null);
  const [conflict, setConflict] = createSignal<MarketplaceInstallConflict | null>(null);

  let authSectionRef: HTMLElement | undefined;
  let noticeTimer: ReturnType<typeof setTimeout> | undefined;
  let previewReqSeq = 0;

  onCleanup(() => {
    previewReqSeq += 1;
    if (noticeTimer !== undefined) {
      clearTimeout(noticeTimer);
      noticeTimer = undefined;
    }
  });

  function showNotice(msg: string): void {
    setActionNotice(msg);
    if (noticeTimer !== undefined) clearTimeout(noticeTimer);
    noticeTimer = setTimeout(() => {
      setActionNotice((cur) => (cur === msg ? null : cur));
      noticeTimer = undefined;
    }, 3600);
  }

  async function triggerLoadPreview(
    host: string,
    catalogId: string,
    forceRefresh = false,
  ): Promise<void> {
    const reqSeq = ++previewReqSeq;
    const reqEpoch = getHostMarketplaceEpoch(host);
    setPreviewLoading(true);
    setPreviewError(null);
    try {
      await loadCatalogEntry(host, catalogId, { includePreview: true, forceRefresh });
    } catch (err) {
      if (
        previewReqSeq === reqSeq &&
        getHostMarketplaceEpoch(host) === reqEpoch &&
        props.host.trim() === host
      ) {
        setPreviewError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (
        previewReqSeq === reqSeq &&
        getHostMarketplaceEpoch(host) === reqEpoch &&
        props.host.trim() === host
      ) {
        setPreviewLoading(false);
      }
    }
  }

  // Subscribe host & load preview + installed list when opened.
  createEffect(() => {
    if (!props.open) {
      previewReqSeq += 1;
      setPreviewLoading(false);
      setPreviewError(null);
      return;
    }
    const host = props.host.trim();
    const catalogId = props.catalogId.trim();
    if (!host || !catalogId) return;

    setActionError(null);
    setActionNotice(null);
    setConflict(null);

    const unsub = subscribeMarketplaceHost(host);
    onCleanup(() => {
      previewReqSeq += 1;
      unsub();
    });

    void triggerLoadPreview(host, catalogId, false);
    void loadInstalledPlugins(host).catch(() => {});
  });

  // Reset local transient feedback on account switch.
  createEffect(() => {
    const _epoch = getHostMarketplaceEpoch(props.host);
    void _epoch;
    previewReqSeq += 1;
    setPreviewLoading(false);
    setPreviewError(null);
    setInstalling(false);
    setToggling(false);
    setUninstalling(false);
    setActionError(null);
    setActionNotice(null);
    setConflict(null);
  });

  const entryState = createMemo(() => getCatalogEntryState(props.host, props.catalogId));
  const catalogInfo = createMemo(() => entryState().info);
  const installedList = createMemo(() => getInstalledPlugins(props.host));

  const installedPlugin = createMemo<CustomItem | null>(() => {
    const info = catalogInfo();
    const entry = info ?? { id: props.catalogId, marketplace: undefined };
    return matchInstalledPlugin(entry, installedList());
  });

  const resolvedPluginId = createMemo(() => {
    const inst = installedPlugin();
    if (inst) return resolveLsPluginId(inst);
    return extractCatalogIdLeaf(props.catalogId);
  });

  // Load auth providers whenever the plugin is installed and modal is open.
  createEffect(() => {
    if (!props.open) return;
    const host = props.host.trim();
    const inst = installedPlugin();
    if (!host || !inst) return;
    const pid = resolveLsPluginId(inst);
    if (!pid) return;
    void loadAuthProviders(host, {
      pluginId: pid,
      syncRemoteSignIns: true,
    }).catch(() => {});
  });

  const authState = createMemo(() => getAuthProvidersState(props.host));
  const pluginProviders = createMemo(() => {
    const inst = installedPlugin();
    if (!inst) return [];
    const pid = resolveLsPluginId(inst);
    if (!pid) return [];
    return getPluginAuthProviders(props.host, pid);
  });

  const showAuthSection = createMemo(() => {
    if (!installedPlugin()) return false;
    return (
      pluginProviders().length > 0 ||
      Boolean(props.focusAuth) ||
      authState().status === "loading"
    );
  });

  // Scroll auth section into view if opened with focusAuth=true.
  createEffect(() => {
    if (!props.open || !props.focusAuth || !showAuthSection()) return;
    queueMicrotask(() => {
      if (!authSectionRef || !authSectionRef.isConnected) return;
      const reduced =
        typeof window !== "undefined" &&
        window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
      authSectionRef.scrollIntoView({
        behavior: reduced ? "auto" : "smooth",
        block: "start",
      });
    });
  });

  const conflictExisting = createMemo<CustomItem | null>(() => {
    const c = conflict();
    if (!c?.installDir) return null;
    const conflictKind = (c.kind || catalogInfo()?.kind || "plugin").trim().toLowerCase();
    if (conflictKind === "skill") return null;
    return (
      installedList().find((item) => resolveLsPluginId(item) === c.installDir) ?? null
    );
  });

  const displayName = createMemo(
    () =>
      catalogInfo()?.displayName ||
      installedPlugin()?.name ||
      extractCatalogIdLeaf(props.catalogId) ||
      props.catalogId,
  );

  const versionLabel = createMemo(() =>
    formatLsPluginVersion(installedPlugin()?.version || catalogInfo()?.version),
  );

  const kind = createMemo<MarketplaceCustomizationKind>(
    () => catalogInfo()?.kind ?? "plugin",
  );

  const scopeLabel = createMemo(() => formatPluginScopeLabel(props.host, kind()));

  const toggleGuard = createMemo(() => {
    const inst = installedPlugin();
    return inst ? canToggleLsPlugin(inst) : { allowed: false };
  });

  const uninstallGuard = createMemo(() => {
    const inst = installedPlugin();
    return inst ? canUninstallLsPlugin(inst) : { allowed: false };
  });

  const safeAuthorUrl = createMemo(() =>
    isSafeExternalAuthUrl(catalogInfo()?.authorUrl) ? catalogInfo()!.authorUrl!.trim() : null,
  );
  const safeHomepage = createMemo(() =>
    isSafeExternalAuthUrl(catalogInfo()?.homepage) ? catalogInfo()!.homepage!.trim() : null,
  );
  const safeRepository = createMemo(() =>
    isSafeExternalAuthUrl(catalogInfo()?.repository) ? catalogInfo()!.repository!.trim() : null,
  );

  const isBusy = () => installing() || toggling() || uninstalling();

  async function handleInstall(): Promise<void> {
    const host = props.host.trim();
    const catalogId = props.catalogId.trim();
    if (!host || !catalogId || isBusy()) return;

    const reqEpoch = getHostMarketplaceEpoch(host);
    setInstalling(true);
    setActionError(null);
    setActionNotice(null);
    try {
      const res = await installCustomization(host, catalogId);
      if (getHostMarketplaceEpoch(host) !== reqEpoch || props.host.trim() !== host) return;
      if (res.conflict) {
        setConflict(res.conflict);
        return;
      }
      if (!res.success) {
        setActionError(zh.cardInstallFailed(res.message || commonText.error));
        return;
      }
      showNotice(zh.modalInstallSuccess(displayName()));
    } catch (err) {
      if (getHostMarketplaceEpoch(host) === reqEpoch && props.host.trim() === host) {
        setActionError(zh.cardInstallFailed(err instanceof Error ? err.message : String(err)));
      }
    } finally {
      if (getHostMarketplaceEpoch(host) === reqEpoch && props.host.trim() === host) {
        setInstalling(false);
      }
    }
  }

  async function handleToggle(): Promise<void> {
    const host = props.host.trim();
    const inst = installedPlugin();
    if (!host || !inst || isBusy()) return;

    const guard = canToggleLsPlugin(inst);
    if (!guard.allowed) {
      if (guard.reason) setActionError(guard.reason);
      return;
    }

    const reqEpoch = getHostMarketplaceEpoch(host);
    const pluginId = resolveLsPluginId(inst);
    const nextEnabled = !inst.enabled;
    setToggling(true);
    setActionError(null);
    try {
      const result = await invoke<LsPluginActionResult>("toggle_ls_plugin", {
        host,
        pluginId,
        enabled: nextEnabled,
      });
      await invalidateHostPluginState(host, { syncRemoteSignIns: true });
      if (getHostMarketplaceEpoch(host) === reqEpoch && props.host.trim() === host) {
        showNotice(formatLsPluginToggleNotice(inst, nextEnabled, result));
      }
    } catch (err) {
      if (getHostMarketplaceEpoch(host) === reqEpoch && props.host.trim() === host) {
        setActionError(zh.modalToggleFailed(err instanceof Error ? err.message : String(err)));
      }
    } finally {
      if (getHostMarketplaceEpoch(host) === reqEpoch && props.host.trim() === host) {
        setToggling(false);
      }
    }
  }

  async function handleUninstall(): Promise<void> {
    const host = props.host.trim();
    const inst = installedPlugin();
    if (!host || !inst || isBusy()) return;

    const guard = canUninstallLsPlugin(inst);
    if (!guard.allowed) {
      if (guard.reason) setActionError(guard.reason);
      return;
    }

    const reqEpoch = getHostMarketplaceEpoch(host);
    const confirmed = await askConfirm(buildLsPluginUninstallConfirm(inst));
    if (!confirmed) return;
    if (getHostMarketplaceEpoch(host) !== reqEpoch || props.host.trim() !== host) return;

    const pluginId = resolveLsPluginId(inst);
    setUninstalling(true);
    setActionError(null);
    try {
      const result = await invoke<LsPluginActionResult>("uninstall_ls_plugin", {
        host,
        pluginId,
        path: inst.path || null,
      });
      await invalidateHostPluginState(host, { syncRemoteSignIns: true });
      if (getHostMarketplaceEpoch(host) === reqEpoch && props.host.trim() === host) {
        showNotice(formatLsPluginUninstallNotice(inst, result));
      }
    } catch (err) {
      if (getHostMarketplaceEpoch(host) === reqEpoch && props.host.trim() === host) {
        setActionError(zh.modalUninstallFailed(err instanceof Error ? err.message : String(err)));
      }
    } finally {
      if (getHostMarketplaceEpoch(host) === reqEpoch && props.host.trim() === host) {
        setUninstalling(false);
      }
    }
  }

  function handleOpenInSettings(): void {
    const target = resolvedPluginId();
    props.onClose();
    if (target) {
      props.onOpenCustomization?.(target);
    }
  }

  const isForceDisabled = () =>
    Boolean(installedPlugin()?.forceDisabled || catalogInfo()?.forceDisabled);
  const disabledReason = () =>
    installedPlugin()?.disabledReason?.trim() || catalogInfo()?.disabledReason?.trim() || "";

  const isPreviewLoading = () => previewLoading() && !catalogInfo()?.readme?.trim();
  const effectivePreviewError = () =>
    previewError() || (entryState().status === "error" ? entryState().error : null);

  return (
    <>
      <ModalShell
        open={props.open}
        onClose={props.onClose}
        size="lg"
        ariaLabel={displayName()}
        modalClass="ls-plugin-control-modal"
        bodyClass="ls-plugin-control-body"
        header={
          <div class="ls-plugin-modal-head">
            <div class="ls-plugin-modal-identity">
              <LsPluginLogo
                logo={catalogInfo()?.logo}
                kind={kind()}
                name={displayName()}
                size="lg"
              />
              <div class="ls-plugin-modal-titles">
                <div class="ls-plugin-modal-title-row">
                  <h2 class="ag-modal-title ls-plugin-modal-name">{displayName()}</h2>
                  <Badge tone="muted">
                    {kind() === "skill" ? zh.kindSkill : zh.kindPlugin}
                  </Badge>
                  <Show when={versionLabel()}>
                    {(ver) => <Badge tone="muted">{ver()}</Badge>}
                  </Show>
                  <Show when={catalogInfo()?.hasHooks}>
                    <Badge tone="muted">{zh.modalHasHooksHint}</Badge>
                  </Show>
                </div>
                <p class="ag-modal-subtitle ls-plugin-modal-scope">{scopeLabel()}</p>
              </div>
            </div>

            <div class="ls-plugin-modal-head-actions">
              <Show when={props.onOpenCustomization}>
                <Button size="sm" variant="secondary" onClick={handleOpenInSettings}>
                  <Settings2 size={ICON_SIZE.sm} />
                  <span>{zh.modalManageInSettings}</span>
                </Button>
              </Show>
              <IconButton
                size="md"
                variant="ghost"
                label={zh.modalCloseLabel}
                onClick={props.onClose}
              >
                <X size={ICON_SIZE.md} />
              </IconButton>
            </div>
          </div>
        }
      >
        <div class="ls-plugin-modal-content">
          {/* Status & Action Toolbar */}
          <div class="ls-plugin-modal-toolbar">
            <div class="ls-plugin-modal-status-group">
              <Show
                when={installedPlugin()}
                fallback={
                  <>
                    <Badge tone="muted">{zh.modalStatusNotInstalled}</Badge>
                    <Show when={catalogInfo()?.forceDisabled}>
                      <Badge tone="danger">{zh.modalStatusForceDisabled}</Badge>
                    </Show>
                  </>
                }
              >
                {(inst) => (
                  <>
                    <Badge tone="success">{zh.modalStatusInstalled}</Badge>
                    <Show
                      when={inst().forceDisabled}
                      fallback={
                        <Badge tone={inst().enabled ? "success" : "warn"}>
                          {inst().enabled ? zh.modalStatusEnabled : zh.modalStatusDisabled}
                        </Badge>
                      }
                    >
                      <Badge tone="danger">{zh.modalStatusForceDisabled}</Badge>
                    </Show>
                  </>
                )}
              </Show>
            </div>

            <div class="ls-plugin-modal-action-group">
              <Show
                when={installedPlugin()}
                fallback={
                  <Show when={!catalogInfo()?.forceDisabled}>
                    <Button
                      size="sm"
                      variant="primary"
                      loading={installing()}
                      disabled={isBusy() || entryState().status === "not_found"}
                      onClick={() => void handleInstall()}
                    >
                      <Show
                        when={installing()}
                        fallback={<Download size={ICON_SIZE.sm} />}
                      >
                        <Loader2 size={ICON_SIZE.sm} class="ls-modal-spin" />
                      </Show>
                      <span>{installing() ? zh.cardInstalling : zh.cardInstall}</span>
                    </Button>
                  </Show>
                }
              >
                {(inst) => (
                  <>
                    <Show when={!inst().forceDisabled}>
                      <Button
                        size="sm"
                        variant={inst().enabled ? "secondary" : "primary"}
                        loading={toggling()}
                        disabled={isBusy() || !toggleGuard().allowed}
                        title={toggleGuard().reason}
                        onClick={() => void handleToggle()}
                      >
                        <Power size={ICON_SIZE.sm} />
                        <span>
                          {toggling()
                            ? inst().enabled
                              ? zh.modalDisablingBtn
                              : zh.modalEnablingBtn
                            : inst().enabled
                              ? zh.modalDisableBtn
                              : zh.modalEnableBtn}
                        </span>
                      </Button>
                    </Show>

                    <Show when={!inst().isBuiltin && !inst().isManaged}>
                      <Button
                        size="sm"
                        variant="danger"
                        loading={uninstalling()}
                        disabled={isBusy() || !uninstallGuard().allowed}
                        title={uninstallGuard().reason}
                        onClick={() => void handleUninstall()}
                      >
                        <Trash2 size={ICON_SIZE.sm} />
                        <span>
                          {uninstalling()
                            ? zh.modalUninstallingBtn
                            : inst().isSymlink
                              ? zh.modalUnlinkBtn
                              : zh.modalUninstallBtn}
                        </span>
                      </Button>
                    </Show>
                  </>
                )}
              </Show>
            </div>
          </div>

          {/* Description & metadata links */}
          <Show when={catalogInfo()?.description || installedPlugin()?.description}>
            <p class="ls-plugin-modal-desc">
              {catalogInfo()?.description || installedPlugin()?.description}
            </p>
          </Show>

          <Show when={catalogInfo()?.authorName || safeHomepage() || safeRepository()}>
            <div class="ls-plugin-modal-links">
              <Show when={catalogInfo()?.authorName}>
                <span class="ls-plugin-modal-meta-item">
                  <span class="ls-plugin-modal-meta-label">{zh.modalAuthorLabel}</span>
                  <Show
                    when={safeAuthorUrl()}
                    fallback={<span>{catalogInfo()!.authorName}</span>}
                  >
                    {(url) => (
                      <button
                        type="button"
                        class="ls-plugin-modal-ext-link"
                        onClick={() => openExternalLink(url())}
                      >
                        <span>{catalogInfo()!.authorName}</span>
                        <ExternalLink size={ICON_SIZE.xs} />
                      </button>
                    )}
                  </Show>
                </span>
              </Show>
              <Show when={safeHomepage()}>
                {(url) => (
                  <button
                    type="button"
                    class="ls-plugin-modal-ext-link"
                    onClick={() => openExternalLink(url())}
                  >
                    <span>{zh.modalHomepageLink}</span>
                    <ExternalLink size={ICON_SIZE.xs} />
                  </button>
                )}
              </Show>
              <Show when={safeRepository()}>
                {(url) => (
                  <button
                    type="button"
                    class="ls-plugin-modal-ext-link"
                    onClick={() => openExternalLink(url())}
                  >
                    <span>{zh.modalRepositoryLink}</span>
                    <ExternalLink size={ICON_SIZE.xs} />
                  </button>
                )}
              </Show>
            </div>
          </Show>

          {/* Status banners */}
          <Show when={isForceDisabled() && disabledReason()}>
            <div class="ls-modal-banner is-error" role="alert">
              <AlertTriangle size={ICON_SIZE.sm} />
              <span>{disabledReason()}</span>
            </div>
          </Show>

          <Show when={installedPlugin() && !installedPlugin()!.enabled && !installedPlugin()!.forceDisabled}>
            <div class="ls-modal-banner is-warn" role="status">
              <AlertTriangle size={ICON_SIZE.sm} />
              <span>{zh.modalDisabledSetupHint}</span>
            </div>
          </Show>

          <Show when={actionError()}>
            {(err) => (
              <div class="ls-modal-banner is-error" role="alert">
                <AlertTriangle size={ICON_SIZE.sm} />
                <span>{err()}</span>
              </div>
            )}
          </Show>

          <Show when={actionNotice()}>
            {(msg) => (
              <div class="ls-modal-banner is-success" role="status">
                <CheckCircle2 size={ICON_SIZE.sm} />
                <span>{msg()}</span>
              </div>
            )}
          </Show>

          {/* Auth section prioritized on top when installed & applicable */}
          <Show when={showAuthSection()}>
            <section
              ref={authSectionRef}
              class="ls-plugin-modal-section"
              classList={{ "is-focused": Boolean(props.focusAuth) }}
            >
              <h3 class="ls-plugin-modal-section-title">{zh.modalAuthSectionTitle}</h3>
              <LsPluginAuthSection
                host={props.host}
                pluginId={resolvedPluginId()}
              />
            </section>
          </Show>

          {/* README / Skill preview */}
          <section class="ls-plugin-modal-section">
            <h3 class="ls-plugin-modal-section-title">{zh.modalPreviewTitle}</h3>
            <Show
              when={!isPreviewLoading()}
              fallback={
                <div class="ls-plugin-modal-preview-state">
                  <Loader2 size={ICON_SIZE.sm} class="ls-modal-spin" />
                  <span>{zh.modalPreviewLoading}</span>
                </div>
              }
            >
              <Show
                when={catalogInfo()?.readme?.trim()}
                fallback={
                  <Show
                    when={effectivePreviewError()}
                    fallback={
                      <div class="ls-plugin-modal-preview-empty">
                        {entryState().status === "not_found"
                          ? zh.cardNotFoundDesc(props.catalogId)
                          : zh.modalPreviewEmpty}
                      </div>
                    }
                  >
                    {(err) => (
                      <div class="ls-plugin-modal-preview-error" role="alert">
                        <AlertTriangle size={ICON_SIZE.sm} />
                        <span class="ls-plugin-modal-preview-error-text">{err()}</span>
                        <Button
                          size="sm"
                          variant="secondary"
                          onClick={() =>
                            void triggerLoadPreview(
                              props.host.trim(),
                              props.catalogId.trim(),
                              true,
                            )
                          }
                        >
                          <RefreshCw size={ICON_SIZE.xs} />
                          <span>{commonText.retry}</span>
                        </Button>
                      </div>
                    )}
                  </Show>
                }
              >
                {(readme) => (
                  <div class="ls-plugin-modal-readme">
                    <MarkdownMessage
                      role="assistant"
                      host={props.host}
                      text={readme()}
                      disablePluginCards={true}
                      showSuggestions={false}
                      showActions={false}
                      onOpenCustomization={(pid) => {
                        props.onClose();
                        props.onOpenCustomization?.(pid);
                      }}
                    />
                  </div>
                )}
              </Show>
            </Show>
          </section>
        </div>
      </ModalShell>

      <LsPluginConflictModal
        open={Boolean(conflict())}
        host={props.host}
        catalogId={props.catalogId}
        conflict={conflict()}
        incoming={catalogInfo()}
        existing={conflictExisting()}
        onClose={() => setConflict(null)}
        onOpenCustomization={(pid) => {
          setConflict(null);
          props.onClose();
          props.onOpenCustomization?.(pid);
        }}
        onReplaced={() => {
          showNotice(zh.modalInstallSuccess(displayName()));
        }}
      />
    </>
  );
}
