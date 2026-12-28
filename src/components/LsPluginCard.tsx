import {
  AlertCircle,
  ArrowUpRight,
  Check,
  Download,
  Loader2,
  LogIn,
  Puzzle,
  RefreshCw,
  Settings2,
} from "lucide-solid";
import { createEffect, createMemo, createSignal, Match, onCleanup, Show, Switch, type JSX } from "solid-js";
import {
  extractCatalogIdLeaf,
  matchInstalledPlugin,
  pluginNeedsSignIn,
  type MarketplaceInstallConflict,
} from "../lib/lsMarketplace";
import {
  getCatalogEntryState,
  getHostMarketplaceEpoch,
  getInstalledPlugins,
  getPluginAuthProviders,
  installCustomization,
  loadAuthProviders,
  loadCatalogEntry,
  loadInstalledPlugins,
  subscribeMarketplaceHost,
} from "../lib/lsMarketplaceStore";
import { resolveLsPluginId, type CustomItem } from "../lib/lsPlugins";
import { commonText, lsMarketplaceText as zh } from "../locales/zh-CN";
import { LsPluginConflictModal, LsPluginControlModal, LsPluginLogo } from "./LsPluginControlModal";
import { Badge, Button, Card, ICON_SIZE } from "./ui";
import "./LsPluginCard.css";

export type LsPluginCardProps = {
  host?: string;
  catalogId: string;
  onOpenCustomization?: (pluginId: string) => void;
};

export function LsPluginCard(props: LsPluginCardProps): JSX.Element {
  const [modalOpen, setModalOpen] = createSignal(false);
  const [modalFocusAuth, setModalFocusAuth] = createSignal(false);
  const [installing, setInstalling] = createSignal(false);
  const [installError, setInstallError] = createSignal<string | null>(null);
  const [conflict, setConflict] = createSignal<MarketplaceInstallConflict | null>(null);

  const cleanHost = () => props.host?.trim() ?? "";
  const cleanCatalogId = () => props.catalogId.trim();
  const fallbackTargetId = () => extractCatalogIdLeaf(cleanCatalogId()) || cleanCatalogId();

  // Subscribe host and load lightweight catalog summary + installed plugins snapshot.
  createEffect(() => {
    const host = cleanHost();
    const catalogId = cleanCatalogId();
    if (!host || !catalogId) return;

    const unsub = subscribeMarketplaceHost(host);
    onCleanup(unsub);

    void loadCatalogEntry(host, catalogId, { includePreview: false }).catch(() => {});
    void loadInstalledPlugins(host).catch(() => {});
  });

  // Clear local transient errors/conflicts when account epoch switches.
  createEffect(() => {
    const host = cleanHost();
    if (!host) return;
    const _epoch = getHostMarketplaceEpoch(host);
    void _epoch;
    setInstalling(false);
    setInstallError(null);
    setConflict(null);
  });

  const entryState = createMemo(() => getCatalogEntryState(cleanHost(), cleanCatalogId()));
  const catalogInfo = createMemo(() => entryState().info);
  const installedList = createMemo(() => getInstalledPlugins(cleanHost()));

  const installedPlugin = createMemo<CustomItem | null>(() => {
    const info = catalogInfo();
    const entry = info ?? { id: cleanCatalogId(), marketplace: undefined };
    return matchInstalledPlugin(entry, installedList());
  });

  // Ensure auth providers are loaded whenever this card corresponds to an installed plugin.
  createEffect(() => {
    const host = cleanHost();
    const inst = installedPlugin();
    if (!host || !inst) return;
    void loadAuthProviders(host).catch(() => {});
  });

  const pluginAuthProviders = createMemo(() => {
    const host = cleanHost();
    const inst = installedPlugin();
    if (!host || !inst) return [];
    const pid = resolveLsPluginId(inst);
    if (!pid) return [];
    return getPluginAuthProviders(host, pid);
  });

  const needsSignIn = createMemo(
    () => pluginAuthProviders().length > 0 && pluginNeedsSignIn(pluginAuthProviders()),
  );

  const conflictExisting = createMemo<CustomItem | null>(() => {
    const c = conflict();
    if (!c?.installDir) return null;
    const conflictKind = (c.kind || catalogInfo()?.kind || "plugin").trim().toLowerCase();
    if (conflictKind === "skill") return null;
    return installedList().find((item) => resolveLsPluginId(item) === c.installDir) ?? null;
  });

  const displayName = createMemo(
    () => catalogInfo()?.displayName || installedPlugin()?.name || fallbackTargetId(),
  );

  const isForceDisabled = createMemo(() =>
    Boolean(installedPlugin()?.forceDisabled || catalogInfo()?.forceDisabled),
  );

  const isDisabledOnly = createMemo(() => {
    const inst = installedPlugin();
    return Boolean(inst && !inst.enabled && !inst.forceDisabled);
  });

  const subtitleText = createMemo(() => {
    if (installError()) return installError()!;
    if (isForceDisabled()) {
      return (
        installedPlugin()?.disabledReason?.trim() ||
        catalogInfo()?.disabledReason?.trim() ||
        catalogInfo()?.description ||
        ""
      );
    }
    if (isDisabledOnly()) {
      return zh.cardDisabledHint;
    }
    return catalogInfo()?.description || installedPlugin()?.description || "";
  });

  function openModal(focusAuth = false): void {
    if (!cleanHost()) return;
    setModalFocusAuth(focusAuth);
    setModalOpen(true);
  }

  function handleCardClick(event: MouseEvent): void {
    const target = event.target as HTMLElement | null;
    if (target?.closest("button, a, input")) return;
    openModal(false);
  }

  function handleCardKeyDown(event: KeyboardEvent): void {
    const target = event.target as HTMLElement | null;
    if (target && target !== event.currentTarget && target.closest("button, a, input")) {
      return;
    }
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      openModal(false);
    }
  }

  async function handleInstall(event: MouseEvent): Promise<void> {
    event.stopPropagation();
    const host = cleanHost();
    const catalogId = cleanCatalogId();
    if (!host || !catalogId || installing()) return;

    const reqEpoch = getHostMarketplaceEpoch(host);
    setInstalling(true);
    setInstallError(null);
    try {
      const res = await installCustomization(host, catalogId);
      if (getHostMarketplaceEpoch(host) !== reqEpoch || cleanHost() !== host) return;
      if (res.conflict) {
        setConflict(res.conflict);
        return;
      }
      if (!res.success) {
        setInstallError(zh.cardInstallFailed(res.message || commonText.error));
        return;
      }
    } catch (err) {
      if (getHostMarketplaceEpoch(host) === reqEpoch && cleanHost() === host) {
        setInstallError(zh.cardInstallFailed(err instanceof Error ? err.message : String(err)));
      }
    } finally {
      if (getHostMarketplaceEpoch(host) === reqEpoch && cleanHost() === host) {
        setInstalling(false);
      }
    }
  }

  function handleRetry(event: MouseEvent): void {
    event.stopPropagation();
    const host = cleanHost();
    const catalogId = cleanCatalogId();
    if (!host || !catalogId) return;
    setInstallError(null);
    void loadCatalogEntry(host, catalogId, { includePreview: false, forceRefresh: true }).catch(() => {});
    void loadInstalledPlugins(host, { forceRefresh: true }).catch(() => {});
  }

  const cardStatus = () => {
    const st = entryState().status;
    if (catalogInfo()) return "ready" as const;
    if (st === "not_found") return "not_found" as const;
    if (st === "error") return "error" as const;
    return "loading" as const;
  };

  return (
    <Show
      when={cleanHost()}
      fallback={
        <button
          type="button"
          class="md-action-pill is-customization ls-plugin-card-fallback-pill"
          disabled={!props.onOpenCustomization}
          title={zh.cardNoHostTitle(cleanCatalogId())}
          onClick={() => props.onOpenCustomization?.(fallbackTargetId())}
        >
          <Puzzle size={ICON_SIZE.xs} />
          <span>{`customization://${fallbackTargetId()}`}</span>
          <ArrowUpRight size={ICON_SIZE.xs} class="md-action-pill-arrow" />
        </button>
      }
    >
      <div class="ls-plugin-card-wrap">
        <Switch>
          <Match when={cardStatus() === "loading"}>
            <Card class="ls-plugin-card is-loading" aria-label={zh.cardLoadingLabel} aria-busy="true">
              <div class="ls-plugin-card-skeleton-icon" />
              <div class="ls-plugin-card-skeleton-lines">
                <div class="ls-plugin-card-skeleton-line is-title" />
                <div class="ls-plugin-card-skeleton-line is-desc" />
              </div>
              <div class="ls-plugin-card-skeleton-btn" />
            </Card>
          </Match>

          <Match when={cardStatus() === "not_found" || cardStatus() === "error"}>
            <Card class="ls-plugin-card is-unavailable">
              <div class="ls-plugin-card-fallback-icon" aria-hidden="true">
                <AlertCircle size={ICON_SIZE.md} />
              </div>
              <div class="ls-plugin-card-meta">
                <div class="ls-plugin-card-title-row">
                  <span class="ls-plugin-card-title">
                    {cardStatus() === "not_found" ? zh.cardNotFoundTitle : zh.cardLoadErrorTitle}
                  </span>
                </div>
                <p
                  class="ls-plugin-card-desc"
                  title={
                    cardStatus() === "not_found"
                      ? zh.cardNotFoundDesc(cleanCatalogId())
                      : entryState().error || zh.cardLoadErrorFallback
                  }
                >
                  {cardStatus() === "not_found"
                    ? zh.cardNotFoundDesc(cleanCatalogId())
                    : entryState().error || zh.cardLoadErrorFallback}
                </p>
              </div>
              <div class="ls-plugin-card-actions">
                <Button size="sm" variant="secondary" onClick={handleRetry}>
                  <RefreshCw size={ICON_SIZE.xs} />
                  <span>{commonText.retry}</span>
                </Button>
                <Show when={cardStatus() === "not_found" && props.onOpenCustomization}>
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={(e) => {
                      e.stopPropagation();
                      props.onOpenCustomization?.(fallbackTargetId());
                    }}
                  >
                    <Settings2 size={ICON_SIZE.xs} />
                    <span>{zh.cardOpenSettings}</span>
                  </Button>
                </Show>
              </div>
            </Card>
          </Match>

          <Match when={cardStatus() === "ready"}>
            <Card
              interactive
              class="ls-plugin-card is-ready"
              classList={{
                "is-force-disabled": isForceDisabled(),
                "is-disabled": isDisabledOnly(),
              }}
              role="button"
              tabIndex={0}
              aria-label={zh.cardOpenDetailAria(displayName())}
              onClick={handleCardClick}
              onKeyDown={handleCardKeyDown}
            >
              <LsPluginLogo
                logo={catalogInfo()?.logo}
                kind={catalogInfo()?.kind}
                name={displayName()}
              />

              <div class="ls-plugin-card-meta">
                <div class="ls-plugin-card-title-row">
                  <span class="ls-plugin-card-title" title={displayName()}>
                    {displayName()}
                  </span>
                  <Show when={catalogInfo()?.kind === "skill"}>
                    <Badge tone="muted">{zh.kindSkill}</Badge>
                  </Show>
                  <Show when={isForceDisabled()}>
                    <Badge tone="danger">{zh.cardBadgeForceDisabled}</Badge>
                  </Show>
                  <Show when={!isForceDisabled() && isDisabledOnly()}>
                    <Badge tone="warn">{zh.cardBadgeDisabled}</Badge>
                  </Show>
                  <Show
                    when={
                      installedPlugin() &&
                      !isForceDisabled() &&
                      !isDisabledOnly() &&
                      needsSignIn()
                    }
                  >
                    <Badge tone="warn">{zh.cardBadgeNeedsSignIn}</Badge>
                  </Show>
                </div>

                <Show when={subtitleText()}>
                  <p
                    class="ls-plugin-card-desc"
                    classList={{
                      "is-error": Boolean(installError()),
                      "is-warn": !installError() && (isForceDisabled() || isDisabledOnly()),
                    }}
                    title={subtitleText()}
                  >
                    {subtitleText()}
                  </p>
                </Show>
              </div>

              <div class="ls-plugin-card-actions">
                <Show
                  when={installedPlugin()}
                  fallback={
                    <Show when={!catalogInfo()?.forceDisabled}>
                      <Button
                        size="sm"
                        variant="primary"
                        loading={installing()}
                        onClick={(e) => void handleInstall(e)}
                      >
                        <Show
                          when={installing()}
                          fallback={<Download size={ICON_SIZE.xs} />}
                        >
                          <Loader2 size={ICON_SIZE.xs} class="ls-card-spin" />
                        </Show>
                        <span>{installing() ? zh.cardInstalling : zh.cardInstall}</span>
                      </Button>
                    </Show>
                  }
                >
                  <Show
                    when={!isForceDisabled() && !isDisabledOnly()}
                    fallback={null}
                  >
                    <Show
                      when={needsSignIn()}
                      fallback={
                        <Button size="sm" variant="secondary" disabled>
                          <Check size={ICON_SIZE.xs} />
                          <span>{zh.cardInstalled}</span>
                        </Button>
                      }
                    >
                      <Button
                        size="sm"
                        variant="primary"
                        onClick={(e) => {
                          e.stopPropagation();
                          openModal(true);
                        }}
                      >
                        <LogIn size={ICON_SIZE.xs} />
                        <span>{zh.cardSignIn}</span>
                      </Button>
                    </Show>
                  </Show>
                </Show>
              </div>
            </Card>
          </Match>
        </Switch>

        <LsPluginControlModal
          open={modalOpen()}
          host={cleanHost()}
          catalogId={cleanCatalogId()}
          focusAuth={modalFocusAuth()}
          onClose={() => setModalOpen(false)}
          onOpenCustomization={props.onOpenCustomization}
        />

        <LsPluginConflictModal
          open={Boolean(conflict())}
          host={cleanHost()}
          catalogId={cleanCatalogId()}
          conflict={conflict()}
          incoming={catalogInfo()}
          existing={conflictExisting()}
          onClose={() => setConflict(null)}
          onOpenCustomization={(pid) => {
            setConflict(null);
            props.onOpenCustomization?.(pid);
          }}
        />
      </div>
    </Show>
  );
}
