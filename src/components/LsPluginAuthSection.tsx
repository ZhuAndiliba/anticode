import {
  AlertCircle,
  Check,
  Copy,
  ExternalLink,
  Eye,
  EyeOff,
  KeyRound,
  Loader2,
  LogIn,
  LogOut,
  Plus,
  RefreshCw,
  ShieldCheck,
  Star,
} from "lucide-solid";
import { createEffect, createMemo, createSignal, For, onCleanup, Show, type JSX } from "solid-js";
import { localInvoke } from "../lib/backend";
import { copyText } from "../lib/clipboard";
import {
  isApiKeyProvider,
  isOAuthProvider,
  isSafeExternalAuthUrl,
  normalizeAuthAccounts,
  providerNeedsSignIn,
  type PluginAuthAccountItem,
  type PluginAuthProviderItem,
} from "../lib/lsMarketplace";
import {
  beginOAuthSignIn,
  clearPendingSignIn,
  completeAuthSecret,
  getAuthProvidersState,
  getHostMarketplaceEpoch,
  getPendingSignIn,
  getPluginAuthProviders,
  loadAuthProviders,
  setDefaultAccount,
  signOutProvider,
  startOAuthPolling,
  stopOAuthPolling,
  subscribeMarketplaceHost,
} from "../lib/lsMarketplaceStore";
import { commonText, lsMarketplaceText as zh } from "../locales/zh-CN";
import { Badge, Button, ICON_SIZE, IconButton, Input } from "./ui";
import "./LsPluginAuthSection.css";

export type LsPluginAuthSectionProps = {
  host: string;
  pluginId: string;
  providers?: readonly PluginAuthProviderItem[];
  compact?: boolean;
  loading?: boolean;
  onAuthChanged?: () => void;
};

type SecretFormTarget = {
  mode: "add" | "reconnect";
  accountId?: string;
};

function openSafeExternalUrl(url: string): void {
  if (!isSafeExternalAuthUrl(url)) return;
  void localInvoke("open_external_url", { url: url.trim() }).catch(() => {});
}

function accountDisplayName(account: PluginAuthAccountItem): string {
  return (
    account.identity?.trim() ||
    account.alias?.trim() ||
    account.accountId?.trim() ||
    zh.authDefaultAccountFallback
  );
}

export function LsPluginAuthSection(props: LsPluginAuthSectionProps): JSX.Element {
  const [secretDrafts, setSecretDrafts] = createSignal<Record<string, string>>({});
  const [showSecrets, setShowSecrets] = createSignal<Record<string, boolean>>({});
  const [secretFormTarget, setSecretFormTarget] = createSignal<Record<string, SecretFormTarget | null>>({});
  const [pasteAddFlags, setPasteAddFlags] = createSignal<Record<string, boolean>>({});
  const [localErrors, setLocalErrors] = createSignal<Record<string, string>>({});
  const [busyActions, setBusyActions] = createSignal<Record<string, string>>({});
  const [copiedUrlKey, setCopiedUrlKey] = createSignal<string | null>(null);

  const localPollStops = new Map<string, () => void>();
  let copiedTimer: ReturnType<typeof setTimeout> | undefined;

  function stopLocalPoller(providerKey?: string): void {
    if (providerKey !== undefined) {
      const stop = localPollStops.get(providerKey);
      if (stop) {
        localPollStops.delete(providerKey);
        stop();
      }
      return;
    }
    const stops = Array.from(localPollStops.values());
    localPollStops.clear();
    for (const stop of stops) {
      stop();
    }
  }

  onCleanup(() => {
    stopLocalPoller();
    if (copiedTimer !== undefined) {
      clearTimeout(copiedTimer);
      copiedTimer = undefined;
    }
  });

  // Subscribe host for account-switch refresh and ensure initial load when needed.
  createEffect(() => {
    const host = props.host.trim();
    const pluginId = props.pluginId.trim();
    if (!host) return;

    const unsub = subscribeMarketplaceHost(host);
    onCleanup(unsub);

    if (props.providers === undefined && pluginId) {
      void loadAuthProviders(host, {
        pluginId,
        syncRemoteSignIns: true,
      }).catch(() => {});
    }
  });

  // Reset local drafts, errors, and pollers whenever host, pluginId, or account epoch changes.
  createEffect(() => {
    const host = props.host.trim();
    const _pluginId = props.pluginId.trim();
    const _epoch = getHostMarketplaceEpoch(host);
    void _pluginId;
    void _epoch;

    stopLocalPoller();
    setSecretDrafts({});
    setShowSecrets({});
    setSecretFormTarget({});
    setPasteAddFlags({});
    setLocalErrors({});
    setBusyActions({});
    setCopiedUrlKey(null);
  });

  const storeAuthState = createMemo(() => getAuthProvidersState(props.host));

  const providers = createMemo<readonly PluginAuthProviderItem[]>(() => {
    if (props.providers !== undefined) return props.providers;
    return getPluginAuthProviders(props.host, props.pluginId);
  });

  const isLoading = createMemo(() => {
    if (props.loading) return true;
    if (props.providers !== undefined) return false;
    return storeAuthState().status === "loading" && providers().length === 0;
  });

  const loadError = createMemo(() => {
    if (props.providers !== undefined) return null;
    if (providers().length > 0) return null;
    return storeAuthState().status === "error" ? storeAuthState().error : null;
  });

  // Re-attach polling cleanly when an existing redirect sign-in is already pending on mount.
  createEffect(() => {
    const host = props.host.trim();
    const pluginId = props.pluginId.trim();
    const currentEpoch = getHostMarketplaceEpoch(host);
    if (!host || !pluginId) return;

    const list = providers();
    const activeKeys = new Set<string>();
    for (const item of list) {
      const pending = getPendingSignIn(host, pluginId, item.provider);
      if (pending && pending.mode === "redirect" && pending.epoch === currentEpoch) {
        activeKeys.add(item.provider);
        if (!localPollStops.has(item.provider)) {
          const stop = startOAuthPolling(host, pluginId, item.provider, {
            onSettled: () => {
              localPollStops.delete(item.provider);
              props.onAuthChanged?.();
            },
          });
          localPollStops.set(item.provider, stop);
        }
      }
    }
    for (const key of Array.from(localPollStops.keys())) {
      if (!activeKeys.has(key)) {
        stopLocalPoller(key);
      }
    }
  });

  function setProviderError(providerName: string, message: string | null): void {
    setLocalErrors((prev) => {
      if (message === null) {
        if (!(providerName in prev)) return prev;
        const next = { ...prev };
        delete next[providerName];
        return next;
      }
      return { ...prev, [providerName]: message };
    });
  }

  function setBusy(key: string, action: string | null): void {
    setBusyActions((prev) => {
      if (action === null) {
        if (!(key in prev)) return prev;
        const next = { ...prev };
        delete next[key];
        return next;
      }
      return { ...prev, [key]: action };
    });
  }

  function clearDraft(providerName: string): void {
    setSecretDrafts((prev) => {
      if (!(providerName in prev)) return prev;
      const next = { ...prev };
      delete next[providerName];
      return next;
    });
    setShowSecrets((prev) => {
      if (!(providerName in prev)) return prev;
      const next = { ...prev };
      delete next[providerName];
      return next;
    });
  }

  function isSameContext(host: string, pluginId: string, reqEpoch: number): boolean {
    return (
      props.host.trim() === host &&
      props.pluginId.trim() === pluginId &&
      getHostMarketplaceEpoch(host) === reqEpoch
    );
  }

  async function handleStartOAuth(
    provider: PluginAuthProviderItem,
    options?: { accountId?: string; addAccount?: boolean },
  ): Promise<void> {
    const host = props.host.trim();
    const pluginId = props.pluginId.trim();
    if (!host || !pluginId) return;

    const reqEpoch = getHostMarketplaceEpoch(host);
    const pKey = provider.provider;
    const busyKey = options?.accountId ? `${pKey}::${options.accountId}` : pKey;
    setProviderError(pKey, null);
    setBusy(busyKey, "oauth");
    try {
      const result = await beginOAuthSignIn({
        host,
        pluginId,
        provider: pKey,
        accountId: options?.accountId,
        addAccount: options?.addAccount,
        openBrowser: true,
      });
      if (!isSameContext(host, pluginId, reqEpoch)) return;

      if (result.mode === "redirect") {
        if (!localPollStops.has(pKey)) {
          const stop = startOAuthPolling(host, pluginId, pKey, {
            onSettled: () => {
              localPollStops.delete(pKey);
              props.onAuthChanged?.();
            },
          });
          localPollStops.set(pKey, stop);
        }
      } else {
        setPasteAddFlags((prev) => ({ ...prev, [pKey]: Boolean(options?.addAccount) }));
        clearDraft(pKey);
      }
    } catch (err) {
      if (isSameContext(host, pluginId, reqEpoch)) {
        setProviderError(pKey, zh.authOAuthStartFailed(err instanceof Error ? err.message : String(err)));
      }
    } finally {
      if (isSameContext(host, pluginId, reqEpoch)) {
        setBusy(busyKey, null);
      }
    }
  }

  function handleCancelPendingOAuth(providerName: string): void {
    const host = props.host.trim();
    const pluginId = props.pluginId.trim();
    stopLocalPoller(providerName);
    if (host && pluginId) {
      stopOAuthPolling(host, pluginId, providerName);
      clearPendingSignIn(host, pluginId, providerName);
    }
    clearDraft(providerName);
    setProviderError(providerName, null);
  }

  async function handleSubmitSecret(
    provider: PluginAuthProviderItem,
    options?: { accountId?: string; addAccount?: boolean },
  ): Promise<void> {
    const host = props.host.trim();
    const pluginId = props.pluginId.trim();
    const pKey = provider.provider;
    const secret = (secretDrafts()[pKey] ?? "").trim();

    if (!host || !pluginId) return;
    if (!secret) {
      setProviderError(pKey, zh.authSecretRequired);
      return;
    }

    const reqEpoch = getHostMarketplaceEpoch(host);
    setProviderError(pKey, null);
    setBusy(pKey, "submit");
    try {
      await completeAuthSecret({
        host,
        pluginId,
        provider: pKey,
        secret,
        accountId: options?.accountId,
        addAccount: options?.addAccount,
      });
      if (!isSameContext(host, pluginId, reqEpoch)) return;
      stopLocalPoller(pKey);
      clearDraft(pKey);
      setSecretFormTarget((prev) => ({ ...prev, [pKey]: null }));
      props.onAuthChanged?.();
    } catch (err) {
      if (isSameContext(host, pluginId, reqEpoch)) {
        setProviderError(
          pKey,
          zh.authSubmitSecretFailed(err instanceof Error ? err.message : String(err)),
        );
      }
    } finally {
      if (isSameContext(host, pluginId, reqEpoch)) {
        setBusy(pKey, null);
      }
    }
  }

  async function handleSignOut(
    provider: PluginAuthProviderItem,
    account: PluginAuthAccountItem,
  ): Promise<void> {
    const host = props.host.trim();
    const pluginId = props.pluginId.trim();
    if (!host || !pluginId) return;

    const reqEpoch = getHostMarketplaceEpoch(host);
    const pKey = provider.provider;
    const busyKey = `${pKey}::${account.accountId || "default"}`;
    setProviderError(pKey, null);
    setBusy(busyKey, "signout");
    try {
      await signOutProvider({
        host,
        pluginId,
        provider: pKey,
        accountId: account.accountId || undefined,
      });
      if (!isSameContext(host, pluginId, reqEpoch)) return;
      stopLocalPoller(pKey);
      props.onAuthChanged?.();
    } catch (err) {
      if (isSameContext(host, pluginId, reqEpoch)) {
        setProviderError(pKey, zh.authSignOutFailed(err instanceof Error ? err.message : String(err)));
      }
    } finally {
      if (isSameContext(host, pluginId, reqEpoch)) {
        setBusy(busyKey, null);
      }
    }
  }

  async function handleSetDefault(
    provider: PluginAuthProviderItem,
    account: PluginAuthAccountItem,
  ): Promise<void> {
    const host = props.host.trim();
    const pluginId = props.pluginId.trim();
    if (!host || !pluginId || !account.accountId || account.cannotBeDefault) return;

    const reqEpoch = getHostMarketplaceEpoch(host);
    const pKey = provider.provider;
    const busyKey = `${pKey}::${account.accountId}`;
    setProviderError(pKey, null);
    setBusy(busyKey, "default");
    try {
      await setDefaultAccount({
        host,
        pluginId,
        provider: pKey,
        accountId: account.accountId,
      });
      if (!isSameContext(host, pluginId, reqEpoch)) return;
      props.onAuthChanged?.();
    } catch (err) {
      if (isSameContext(host, pluginId, reqEpoch)) {
        setProviderError(
          pKey,
          zh.authSetDefaultFailed(err instanceof Error ? err.message : String(err)),
        );
      }
    } finally {
      if (isSameContext(host, pluginId, reqEpoch)) {
        setBusy(busyKey, null);
      }
    }
  }

  async function handleCopyAuthUrl(providerName: string, url: string): Promise<void> {
    if (!isSafeExternalAuthUrl(url)) return;
    const ok = await copyText(url.trim());
    if (!ok) return;
    setCopiedUrlKey(providerName);
    if (copiedTimer !== undefined) clearTimeout(copiedTimer);
    copiedTimer = setTimeout(() => {
      setCopiedUrlKey(null);
      copiedTimer = undefined;
    }, 1800);
  }

  function handleRetryLoad(): void {
    const host = props.host.trim();
    const pluginId = props.pluginId.trim();
    if (!host) return;
    void loadAuthProviders(host, {
      pluginId: pluginId || undefined,
      forceRefresh: true,
      syncRemoteSignIns: true,
    }).catch(() => {});
  }

  return (
    <div class="ls-auth-section" classList={{ "is-compact": Boolean(props.compact) }}>
      <Show when={isLoading()}>
        <div class="ls-auth-state">
          <Loader2 size={ICON_SIZE.sm} class="ls-auth-spin" />
          <span>{zh.authLoading}</span>
        </div>
      </Show>

      <Show when={!isLoading() && loadError()}>
        {(err) => (
          <div class="ls-auth-state is-error" role="alert">
            <AlertCircle size={ICON_SIZE.sm} />
            <span class="ls-auth-state-text">{zh.authLoadFailed(err())}</span>
            <Button size="sm" variant="secondary" onClick={handleRetryLoad}>
              <RefreshCw size={ICON_SIZE.xs} />
              <span>{commonText.retry}</span>
            </Button>
          </div>
        )}
      </Show>

      <Show when={!isLoading() && !loadError() && providers().length === 0}>
        <div class="ls-auth-empty">{zh.authEmpty}</div>
      </Show>

      <Show when={providers().length > 0}>
        <div class="ls-auth-provider-list">
          <For each={providers()}>
            {(provider) => {
              const pKey = () => provider.provider;
              const isOAuth = () => isOAuthProvider(provider);
              const isApiKey = () => isApiKeyProvider(provider);
              const accounts = createMemo(() => normalizeAuthAccounts(provider));
              const pending = () => getPendingSignIn(props.host, props.pluginId, pKey());
              const isPending = () => Boolean(pending() || provider.signInPending);
              const needsSignIn = () => providerNeedsSignIn(provider);
              const providerBusy = () => busyActions()[pKey()] ?? null;
              const errorMsg = () => localErrors()[pKey()] || provider.lastSignInError || null;
              const safeSetupUrl = () =>
                isSafeExternalAuthUrl(provider.setupUrl) ? provider.setupUrl!.trim() : null;

              const apiFormTarget = () => secretFormTarget()[pKey()] ?? null;
              const showApiKeyForm = () =>
                isApiKey() && (accounts().length === 0 || apiFormTarget() !== null);

              const statusBadge = () => {
                if (isPending()) return { tone: "accent" as const, label: zh.authStatusPending };
                if (needsSignIn()) return { tone: "warn" as const, label: zh.authStatusNeedsSignIn };
                if (accounts().length > 0) return { tone: "success" as const, label: zh.authStatusConnected };
                return { tone: "muted" as const, label: zh.authStatusDisconnected };
              };

              const providerTypeLabel = () => {
                if (isOAuth()) return zh.authTypeOAuth;
                if (isApiKey()) return zh.authTypeApiKey;
                return provider.providerType || zh.authTypeApiKey;
              };

              return (
                <div class="ls-auth-provider">
                  <div class="ls-auth-provider-head">
                    <div class="ls-auth-provider-title-group">
                      <span class="ls-auth-provider-icon" aria-hidden="true">
                        <Show when={isOAuth()} fallback={<KeyRound size={ICON_SIZE.sm} />}>
                          <ShieldCheck size={ICON_SIZE.sm} />
                        </Show>
                      </span>
                      <span class="ls-auth-provider-name">{provider.provider}</span>
                      <Badge tone={isOAuth() ? "accent" : "muted"}>{providerTypeLabel()}</Badge>
                      <Badge tone={statusBadge().tone}>{statusBadge().label}</Badge>
                      <Show when={provider.optional}>
                        <Badge tone="muted">{zh.authOptional}</Badge>
                      </Show>
                    </div>

                    <div class="ls-auth-provider-actions">
                      <Show when={isOAuth()}>
                        <Show
                          when={accounts().length === 0}
                          fallback={
                            <Button
                              size="sm"
                              variant="secondary"
                              loading={providerBusy() === "oauth"}
                              disabled={Boolean(providerBusy())}
                              onClick={() => void handleStartOAuth(provider, { addAccount: true })}
                            >
                              <Plus size={ICON_SIZE.xs} />
                              <span>{providerBusy() === "oauth" ? zh.authSigningInBtn : zh.authAddAccountBtn}</span>
                            </Button>
                          }
                        >
                          <Button
                            size="sm"
                            variant="primary"
                            loading={providerBusy() === "oauth"}
                            disabled={Boolean(providerBusy())}
                            onClick={() => void handleStartOAuth(provider, { addAccount: false })}
                          >
                            <LogIn size={ICON_SIZE.xs} />
                            <span>{providerBusy() === "oauth" ? zh.authSigningInBtn : zh.authSignInBtn}</span>
                          </Button>
                        </Show>
                      </Show>

                      <Show when={isApiKey() && accounts().length > 0 && !showApiKeyForm()}>
                        <Button
                          size="sm"
                          variant="secondary"
                          onClick={() => {
                            clearDraft(pKey());
                            setProviderError(pKey(), null);
                            setSecretFormTarget((prev) => ({
                              ...prev,
                              [pKey()]: { mode: "add" },
                            }));
                          }}
                        >
                          <Plus size={ICON_SIZE.xs} />
                          <span>{zh.authAddAccountBtn}</span>
                        </Button>
                      </Show>
                    </div>
                  </div>

                  <Show when={provider.description}>
                    <p class="ls-auth-desc">{provider.description}</p>
                  </Show>

                  <Show when={provider.setupInstructions || safeSetupUrl()}>
                    <div class="ls-auth-setup">
                      <Show when={provider.setupInstructions}>
                        <p class="ls-auth-setup-text">{provider.setupInstructions}</p>
                      </Show>
                      <Show when={safeSetupUrl()}>
                        {(url) => (
                          <button
                            type="button"
                            class="ls-auth-link-btn"
                            onClick={() => openSafeExternalUrl(url())}
                          >
                            <span>{zh.authSetupLink}</span>
                            <ExternalLink size={ICON_SIZE.xs} />
                          </button>
                        )}
                      </Show>
                    </div>
                  </Show>

                  <Show when={provider.domains.length > 0 || provider.scopes.length > 0 || provider.clis.length > 0}>
                    <div class="ls-auth-meta">
                      <Show when={provider.domains.length > 0}>
                        <div class="ls-auth-meta-row">
                          <span class="ls-auth-meta-label">{zh.authDomainsLabel}</span>
                          <div class="ls-auth-chip-list">
                            <For each={provider.domains}>
                              {(domain) => <code class="ls-auth-chip">{domain}</code>}
                            </For>
                          </div>
                        </div>
                      </Show>
                      <Show when={provider.scopes.length > 0}>
                        <div class="ls-auth-meta-row">
                          <span class="ls-auth-meta-label">{zh.authScopesLabel}</span>
                          <div class="ls-auth-chip-list">
                            <For each={provider.scopes}>
                              {(scope) => <code class="ls-auth-chip">{scope}</code>}
                            </For>
                          </div>
                        </div>
                      </Show>
                      <Show when={provider.clis.length > 0}>
                        <div class="ls-auth-meta-row">
                          <span class="ls-auth-meta-label">{zh.authClisLabel}</span>
                          <div class="ls-auth-chip-list">
                            <For each={provider.clis}>
                              {(cli) => <code class="ls-auth-chip">{cli}</code>}
                            </For>
                          </div>
                        </div>
                      </Show>
                    </div>
                  </Show>

                  <Show when={provider.needsAuth && provider.needsAuthReason}>
                    <div class="ls-auth-banner is-warn" role="status">
                      <AlertCircle size={ICON_SIZE.sm} />
                      <span>{provider.needsAuthReason}</span>
                    </div>
                  </Show>

                  <Show when={errorMsg()}>
                    {(err) => (
                      <div class="ls-auth-banner is-error" role="alert">
                        <AlertCircle size={ICON_SIZE.sm} />
                        <span>{err()}</span>
                      </div>
                    )}
                  </Show>

                  {/* OAuth redirect pending banner */}
                  <Show when={pending()?.mode === "redirect" ? pending() : null}>
                    {(p) => {
                      const safeUrl = () =>
                        isSafeExternalAuthUrl(p().authUrl) ? p().authUrl.trim() : null;
                      return (
                        <div class="ls-auth-pending-box" role="status">
                          <div class="ls-auth-pending-row">
                            <Loader2 size={ICON_SIZE.sm} class="ls-auth-spin" />
                            <span class="ls-auth-pending-text">{zh.authWaitingBrowser}</span>
                          </div>
                          <div class="ls-auth-pending-actions">
                            <Show when={safeUrl()}>
                              {(url) => (
                                <Button
                                  size="sm"
                                  variant="secondary"
                                  onClick={() => openSafeExternalUrl(url())}
                                >
                                  <ExternalLink size={ICON_SIZE.xs} />
                                  <span>{zh.authReopenBrowser}</span>
                                </Button>
                              )}
                            </Show>
                            <Button
                              size="sm"
                              variant="ghost"
                              onClick={() => handleCancelPendingOAuth(pKey())}
                            >
                              {zh.authCancelSignIn}
                            </Button>
                          </div>
                        </div>
                      );
                    }}
                  </Show>

                  {/* OAuth paste flow (SSH / Remote Workspace) */}
                  <Show when={pending()?.mode === "paste" ? pending() : null}>
                    {(p) => {
                      const safeUrl = () =>
                        isSafeExternalAuthUrl(p().authUrl) ? p().authUrl.trim() : null;
                      const isVisible = () => Boolean(showSecrets()[pKey()]);
                      const draftVal = () => secretDrafts()[pKey()] ?? "";
                      const isCopied = () => copiedUrlKey() === pKey();

                      return (
                        <div class="ls-auth-secret-box">
                          <p class="ls-auth-secret-hint">{zh.authPasteHint}</p>
                          <Show when={safeUrl()}>
                            {(url) => (
                              <div class="ls-auth-paste-links">
                                <Button
                                  size="sm"
                                  variant="secondary"
                                  onClick={() => openSafeExternalUrl(url())}
                                >
                                  <ExternalLink size={ICON_SIZE.xs} />
                                  <span>{zh.authOpenAuthPage}</span>
                                </Button>
                                <Button
                                  size="sm"
                                  variant="ghost"
                                  onClick={() => void handleCopyAuthUrl(pKey(), url())}
                                >
                                  <Show when={isCopied()} fallback={<Copy size={ICON_SIZE.xs} />}>
                                    <Check size={ICON_SIZE.xs} />
                                  </Show>
                                  <span>{isCopied() ? zh.authCopiedAuthUrl : zh.authCopyAuthUrl}</span>
                                </Button>
                              </div>
                            )}
                          </Show>
                          <form
                            class="ls-auth-secret-form"
                            onSubmit={(e) => {
                              e.preventDefault();
                              void handleSubmitSecret(provider, {
                                accountId: p().accountId,
                                addAccount: pasteAddFlags()[pKey()] || undefined,
                              });
                            }}
                          >
                            <div class="ls-auth-secret-input-wrap">
                              <Input
                                size="sm"
                                type={isVisible() ? "text" : "password"}
                                autocomplete="off"
                                spellcheck={false}
                                placeholder={zh.authPastePlaceholder}
                                value={draftVal()}
                                disabled={providerBusy() === "submit"}
                                onInput={(e) =>
                                  setSecretDrafts((prev) => ({
                                    ...prev,
                                    [pKey()]: e.currentTarget.value,
                                  }))
                                }
                              />
                              <IconButton
                                size="sm"
                                variant="ghost"
                                label={isVisible() ? zh.authHideSecret : zh.authShowSecret}
                                onClick={() =>
                                  setShowSecrets((prev) => ({
                                    ...prev,
                                    [pKey()]: !prev[pKey()],
                                  }))
                                }
                              >
                                <Show when={isVisible()} fallback={<Eye size={ICON_SIZE.sm} />}>
                                  <EyeOff size={ICON_SIZE.sm} />
                                </Show>
                              </IconButton>
                            </div>
                            <Button
                              type="submit"
                              size="sm"
                              variant="primary"
                              loading={providerBusy() === "submit"}
                              disabled={!draftVal().trim() || Boolean(providerBusy())}
                            >
                              {providerBusy() === "submit" ? zh.authSubmittingBtn : zh.authPasteSubmitBtn}
                            </Button>
                            <Button
                              size="sm"
                              variant="ghost"
                              disabled={providerBusy() === "submit"}
                              onClick={() => handleCancelPendingOAuth(pKey())}
                            >
                              {commonText.cancel}
                            </Button>
                          </form>
                        </div>
                      );
                    }}
                  </Show>

                  {/* API Key secret input flow */}
                  <Show when={showApiKeyForm()}>
                    {(() => {
                      const target = () => apiFormTarget();
                      const isVisible = () => Boolean(showSecrets()[pKey()]);
                      const draftVal = () => secretDrafts()[pKey()] ?? "";
                      const canCancel = () => accounts().length > 0;

                      return (
                        <div class="ls-auth-secret-box">
                          <form
                            class="ls-auth-secret-form"
                            onSubmit={(e) => {
                              e.preventDefault();
                              const cur = target();
                              void handleSubmitSecret(provider, {
                                accountId: cur?.mode === "reconnect" ? cur.accountId : undefined,
                                addAccount: cur?.mode === "add" ? true : undefined,
                              });
                            }}
                          >
                            <div class="ls-auth-secret-input-wrap">
                              <Input
                                size="sm"
                                type={isVisible() ? "text" : "password"}
                                autocomplete="off"
                                spellcheck={false}
                                placeholder={zh.authApiKeyPlaceholder}
                                value={draftVal()}
                                disabled={providerBusy() === "submit"}
                                onInput={(e) =>
                                  setSecretDrafts((prev) => ({
                                    ...prev,
                                    [pKey()]: e.currentTarget.value,
                                  }))
                                }
                              />
                              <IconButton
                                size="sm"
                                variant="ghost"
                                label={isVisible() ? zh.authHideSecret : zh.authShowSecret}
                                onClick={() =>
                                  setShowSecrets((prev) => ({
                                    ...prev,
                                    [pKey()]: !prev[pKey()],
                                  }))
                                }
                              >
                                <Show when={isVisible()} fallback={<Eye size={ICON_SIZE.sm} />}>
                                  <EyeOff size={ICON_SIZE.sm} />
                                </Show>
                              </IconButton>
                            </div>
                            <Button
                              type="submit"
                              size="sm"
                              variant="primary"
                              loading={providerBusy() === "submit"}
                              disabled={!draftVal().trim() || Boolean(providerBusy())}
                            >
                              {providerBusy() === "submit" ? zh.authSubmittingBtn : zh.authApiKeySubmitBtn}
                            </Button>
                            <Show when={canCancel()}>
                              <Button
                                size="sm"
                                variant="ghost"
                                disabled={providerBusy() === "submit"}
                                onClick={() => {
                                  clearDraft(pKey());
                                  setProviderError(pKey(), null);
                                  setSecretFormTarget((prev) => ({ ...prev, [pKey()]: null }));
                                }}
                              >
                                {commonText.cancel}
                              </Button>
                            </Show>
                          </form>
                        </div>
                      );
                    })()}
                  </Show>

                  {/* Connected accounts list */}
                  <Show when={accounts().length > 0}>
                    <div class="ls-auth-accounts">
                      <For each={accounts()}>
                        {(account) => {
                          const accKey = () => `${pKey()}::${account.accountId || "default"}`;
                          const accBusy = () => busyActions()[accKey()] ?? null;
                          const displayName = () => accountDisplayName(account);
                          const showLabel = () =>
                            Boolean(account.label?.trim()) && account.label!.trim() !== displayName();
                          const canSetDefault = () =>
                            !account.isDefault &&
                            !account.cannotBeDefault &&
                            Boolean(account.accountId?.trim());

                          return (
                            <div
                              class="ls-auth-account-row"
                              classList={{ "needs-auth": account.needsAuth }}
                            >
                              <div class="ls-auth-account-info">
                                <div class="ls-auth-account-main">
                                  <span class="ls-auth-account-identity" title={displayName()}>
                                    {displayName()}
                                  </span>
                                  <Show when={showLabel()}>
                                    <Badge tone="muted">{account.label}</Badge>
                                  </Show>
                                  <Show when={account.isDefault}>
                                    <Badge tone="accent">{zh.authBadgeDefault}</Badge>
                                  </Show>
                                  <Show when={account.needsAuth}>
                                    <Badge tone="warn" title={account.needsAuthReason || undefined}>
                                      {zh.authBadgeNeedsReauth}
                                    </Badge>
                                  </Show>
                                  <Show when={account.source === "remote"}>
                                    <Badge tone="muted">{zh.authBadgeRemote}</Badge>
                                  </Show>
                                </div>
                                <Show when={account.needsAuth && account.needsAuthReason}>
                                  <div class="ls-auth-account-reason">{account.needsAuthReason}</div>
                                </Show>
                              </div>

                              <div class="ls-auth-account-actions">
                                <Show when={isOAuth()}>
                                  <Button
                                    size="sm"
                                    variant={account.needsAuth ? "primary" : "ghost"}
                                    loading={accBusy() === "oauth"}
                                    disabled={Boolean(accBusy() || providerBusy())}
                                    onClick={() =>
                                      void handleStartOAuth(provider, {
                                        accountId: account.accountId || undefined,
                                        addAccount: false,
                                      })
                                    }
                                  >
                                    <RefreshCw size={ICON_SIZE.xs} />
                                    <span>{zh.authReconnectBtn}</span>
                                  </Button>
                                </Show>

                                <Show when={isApiKey()}>
                                  <Button
                                    size="sm"
                                    variant={account.needsAuth ? "primary" : "ghost"}
                                    disabled={Boolean(accBusy() || providerBusy())}
                                    onClick={() => {
                                      clearDraft(pKey());
                                      setProviderError(pKey(), null);
                                      setSecretFormTarget((prev) => ({
                                        ...prev,
                                        [pKey()]: {
                                          mode: "reconnect",
                                          accountId: account.accountId || undefined,
                                        },
                                      }));
                                    }}
                                  >
                                    <KeyRound size={ICON_SIZE.xs} />
                                    <span>
                                      {account.needsAuth ? zh.authReconnectBtn : zh.authUpdateSecretBtn}
                                    </span>
                                  </Button>
                                </Show>

                                <Show when={canSetDefault()}>
                                  <Button
                                    size="sm"
                                    variant="ghost"
                                    loading={accBusy() === "default"}
                                    disabled={Boolean(accBusy() || providerBusy())}
                                    onClick={() => void handleSetDefault(provider, account)}
                                  >
                                    <Star size={ICON_SIZE.xs} />
                                    <span>
                                      {accBusy() === "default"
                                        ? zh.authSettingDefaultBtn
                                        : zh.authSetDefaultBtn}
                                    </span>
                                  </Button>
                                </Show>

                                <Button
                                  size="sm"
                                  variant="ghost"
                                  loading={accBusy() === "signout"}
                                  disabled={Boolean(accBusy() || providerBusy())}
                                  onClick={() => void handleSignOut(provider, account)}
                                >
                                  <LogOut size={ICON_SIZE.xs} />
                                  <span>
                                    {accBusy() === "signout" ? zh.authSigningOutBtn : zh.authSignOutBtn}
                                  </span>
                                </Button>
                              </div>
                            </div>
                          );
                        }}
                      </For>
                    </div>
                  </Show>
                </div>
              );
            }}
          </For>
        </div>
      </Show>
    </div>
  );
}
