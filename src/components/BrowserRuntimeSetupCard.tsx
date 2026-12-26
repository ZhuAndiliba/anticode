import {
  AlertTriangle,
  ChevronDown,
  ChevronRight,
  Download,
  Globe,
  RefreshCw,
  SlidersHorizontal,
  X,
} from "lucide-solid";
import { For, Show, createEffect, createMemo, createSignal, onCleanup } from "solid-js";
import { Channel, invoke } from "../lib/backend";
import {
  formatBrowserPlatformLabel,
  formatInstallEta,
  formatInstallSpeed,
  normalizeBrowserMirrorMode,
  resolveBrowserSetupPhase,
  validateCustomMirrorBase,
  validateDownloadProxy,
  type BrowserMirrorMode,
} from "../lib/browserRuntimeView";
import { browserPanelText as zh } from "../locales/zh-CN";
import {
  formatBytes,
  type BrowserInstallProgress,
  type BrowserRuntimeStatus,
} from "../types";
import { Badge, Button, Card, Field, ICON_SIZE, Input } from "./ui";
import "./BrowserRuntimeSetupCard.css";

export type BrowserRuntimeSetupCardProps = {
  status: BrowserRuntimeStatus | null;
  probing?: boolean;
  error?: string | null;
  remoteHostName?: string | null;
  mirrorMode: BrowserMirrorMode;
  customMirrorBase: string;
  downloadProxy: string;
  embedded?: boolean;
  onSaveMirrorPrefs?: (patch: {
    browserMirrorMode?: BrowserMirrorMode;
    browserCustomMirrorBase?: string;
    browserDownloadProxy?: string;
  }) => Promise<void> | void;
  onRefreshStatus: () => Promise<void> | void;
  onInstalled: (status: BrowserRuntimeStatus) => Promise<void> | void;
  onOpenSettings?: () => void;
  onSwitchToNative?: () => void;
};

const MIRROR_OPTIONS: readonly { value: BrowserMirrorMode; label: string }[] = [
  { value: "auto", label: zh.setupMirrorAuto },
  { value: "npmmirror", label: zh.setupMirrorNpmmirror },
  { value: "official", label: zh.setupMirrorOfficial },
  { value: "custom", label: zh.setupMirrorCustom },
];

function installStageLabel(stage: BrowserInstallProgress["stage"]): string {
  switch (stage) {
    case "probing":
      return zh.setupStageProbing;
    case "downloading":
      return zh.setupStageDownloading;
    case "verifying":
      return zh.setupStageVerifying;
    case "extracting":
      return zh.setupStageExtracting;
    case "ready":
      return zh.setupStageReady;
    case "cancelled":
      return zh.setupStageCancelled;
    case "error":
      return zh.setupStageError;
  }
}

export function BrowserRuntimeSetupCard(props: BrowserRuntimeSetupCardProps) {
  const [mirrorDraft, setMirrorDraft] = createSignal<BrowserMirrorMode>(
    normalizeBrowserMirrorMode(props.mirrorMode),
  );
  const [customBaseDraft, setCustomBaseDraft] = createSignal(props.customMirrorBase ?? "");
  const [proxyDraft, setProxyDraft] = createSignal(props.downloadProxy ?? "");
  const [advancedOpen, setAdvancedOpen] = createSignal(
    Boolean(props.customMirrorBase?.trim() || props.downloadProxy?.trim() || props.mirrorMode === "custom"),
  );
  const [progress, setProgress] = createSignal<BrowserInstallProgress | null>(null);
  const [busy, setBusy] = createSignal<"install" | "cancel" | "refresh" | null>(null);
  const [localError, setLocalError] = createSignal<string | null>(null);

  let disposed = false;
  onCleanup(() => {
    disposed = true;
  });

  createEffect(() => {
    const incomingMirror = normalizeBrowserMirrorMode(props.mirrorMode);
    const incomingBase = props.customMirrorBase ?? "";
    const incomingProxy = props.downloadProxy ?? "";
    if (busy() !== "install") {
      setMirrorDraft(incomingMirror);
      setCustomBaseDraft(incomingBase);
      setProxyDraft(incomingProxy);
    }
  });

  const mirrorValidation = createMemo(() => validateCustomMirrorBase(customBaseDraft()));
  const proxyValidation = createMemo(() => validateDownloadProxy(proxyDraft()));

  const phase = createMemo(() =>
    resolveBrowserSetupPhase({
      probing: Boolean(props.probing),
      status: props.status,
      progress: progress(),
      error: localError() ?? props.error ?? null,
    }),
  );

  const isBusy = () => busy() !== null;
  const displayError = () => localError() ?? props.error ?? null;

  const targetBadgeLabel = createMemo(() => {
    const plat = formatBrowserPlatformLabel(props.status?.platform);
    if (props.remoteHostName) {
      return `${zh.hostBadgeRemote(props.remoteHostName)} · ${plat}`;
    }
    return `${zh.hostBadgeLocal} · ${plat}`;
  });

  async function persistMirrorPrefsIfNeeded(overrideMode?: BrowserMirrorMode): Promise<boolean> {
    const mode = overrideMode ?? mirrorDraft();
    const baseCheck = validateCustomMirrorBase(customBaseDraft());
    const proxyCheck = validateDownloadProxy(proxyDraft());
    if (!baseCheck.valid) {
      setLocalError("自定义镜像前缀必须以 http:// 或 https:// 开头。");
      return false;
    }
    if (!proxyCheck.valid) {
      setLocalError("下载代理地址必须以 http://、https://、socks5:// 或 socks5h:// 开头。");
      return false;
    }
    if (props.onSaveMirrorPrefs) {
      await props.onSaveMirrorPrefs({
        browserMirrorMode: mode,
        browserCustomMirrorBase: baseCheck.trimmed,
        browserDownloadProxy: proxyCheck.trimmed,
      });
    }
    return true;
  }

  async function handleStartInstall(overrideMode?: BrowserMirrorMode) {
    if (isBusy()) return;
    setLocalError(null);
    const effectiveMode = overrideMode ?? mirrorDraft();
    if (overrideMode) setMirrorDraft(overrideMode);
    const ok = await persistMirrorPrefsIfNeeded(effectiveMode);
    if (!ok) return;

    setBusy("install");
    setProgress({
      stage: "probing",
      version: props.status?.pinnedVersion ?? null,
      downloadedBytes: 0,
      totalBytes: null,
      percent: null,
      message: zh.setupStageProbing,
    });

    try {
      const onProgress = new Channel<BrowserInstallProgress>();
      onProgress.onmessage = (evt) => {
        if (!disposed) setProgress(evt);
      };
      const updated = await invoke<BrowserRuntimeStatus>("browser_runtime_install", {
        mirrorMode: effectiveMode,
        onProgress,
      });
      if (!disposed) {
        setProgress({
          stage: "ready",
          version: updated.version ?? props.status?.pinnedVersion ?? null,
          downloadedBytes: updated.sizeBytes ?? 0,
          totalBytes: updated.sizeBytes ?? null,
          percent: 100,
          message: zh.setupStageReady,
        });
        await props.onInstalled(updated);
      }
    } catch (err) {
      if (!disposed) {
        const msg = err instanceof Error ? err.message : String(err);
        if (/cancel/i.test(msg)) {
          setProgress((prev) =>
            prev
              ? { ...prev, stage: "cancelled", message: zh.setupStageCancelled }
              : { stage: "cancelled", downloadedBytes: 0, message: zh.setupStageCancelled },
          );
        } else {
          setLocalError(msg);
          setProgress(null);
        }
      }
    } finally {
      if (!disposed) setBusy(null);
    }
  }

  async function handleCancelInstall() {
    if (busy() !== "install") return;
    setBusy("cancel");
    try {
      await invoke("browser_runtime_cancel_install");
    } catch {
      // Ignore cancel race
    } finally {
      if (!disposed) {
        setBusy(null);
      }
    }
  }

  async function handleRecheck() {
    if (isBusy()) return;
    setLocalError(null);
    setBusy("refresh");
    try {
      await props.onRefreshStatus();
    } catch (err) {
      if (!disposed) setLocalError(err instanceof Error ? err.message : String(err));
    } finally {
      if (!disposed) setBusy(null);
    }
  }

  const speedLabel = createMemo(() => formatInstallSpeed(progress()?.speedBytesPerSec));
  const etaLabel = createMemo(() =>
    formatInstallEta(
      progress()?.downloadedBytes ?? 0,
      progress()?.totalBytes,
      progress()?.speedBytesPerSec,
    ),
  );

  const bodyContent = () => (
    <>
      <Show when={!props.embedded}>
        <div class="brs-header">
          <div class="brs-icon-box" aria-hidden="true">
            <Globe size={ICON_SIZE.lg} />
          </div>
          <div class="brs-heading">
            <div class="brs-title-row">
              <h2 class="brs-title">{zh.setupTitle}</h2>
              <Show when={props.status || props.remoteHostName}>
                <Badge tone={props.remoteHostName ? "accent" : "muted"}>
                  {targetBadgeLabel()}
                </Badge>
              </Show>
            </div>
            <p class="brs-subtitle">
              {props.remoteHostName
                ? zh.setupSubtitleRemote(props.remoteHostName)
                : zh.setupSubtitleLocal}
            </p>
          </div>
        </div>
      </Show>

      <Show when={props.embedded && (props.status || props.remoteHostName)}>
        <div class="brs-embedded-meta">
          <Badge tone={props.remoteHostName ? "accent" : "muted"}>{targetBadgeLabel()}</Badge>
          <span class="brs-embedded-desc">
            {props.remoteHostName
              ? zh.setupSubtitleRemote(props.remoteHostName)
              : zh.setupSubtitleLocal}
          </span>
        </div>
      </Show>

      <Show when={phase() === "probing"}>
        <div class="brs-loading" role="status" aria-live="polite">
          <RefreshCw size={ICON_SIZE.sm} class="brs-spin" />
          <span>
            {props.remoteHostName
              ? zh.setupProbingRemote(props.remoteHostName)
              : zh.setupProbing}
          </span>
        </div>
      </Show>

      <Show when={phase() !== "probing"}>
        <Show when={(props.status?.missingLibs?.length ?? 0) > 0}>
          <div class="brs-warn-box" role="alert">
            <AlertTriangle size={ICON_SIZE.sm} class="brs-warn-icon" />
            <div class="brs-warn-body">
              <strong>{zh.setupMissingLibsTitle}</strong>
              <code>{props.status?.missingLibs?.join(", ")}</code>
              <Show when={props.status?.installHint}>
                {(hint) => <code class="brs-install-cmd">{hint()}</code>}
              </Show>
            </div>
          </div>
        </Show>

        <Show
          when={phase() !== "unsupported"}
          fallback={
            <div class="brs-fallback-box">
              <strong class="brs-fallback-title">{zh.setupUnsupportedTitle}</strong>
              <p class="brs-fallback-note">
                {props.status?.unsupportedReason || zh.setupUnsupportedFallback}
              </p>
              <div class="brs-secondary-row">
                <Show when={!props.embedded && props.onOpenSettings}>
                  <Button variant="primary" size="md" onClick={() => props.onOpenSettings?.()}>
                    <SlidersHorizontal size={ICON_SIZE.sm} />
                    {zh.setupCustomPathLink}
                  </Button>
                </Show>
                <Button
                  variant="secondary"
                  size="md"
                  loading={busy() === "refresh"}
                  disabled={isBusy()}
                  onClick={() => void handleRecheck()}
                >
                  <RefreshCw size={ICON_SIZE.sm} />
                  {zh.setupRecheckBtn}
                </Button>
              </div>
            </div>
          }
        >
          <div class="brs-mirror-block">
            <span class="brs-mirror-label">{zh.setupMirrorLabel}</span>
            <div class="brs-mirror-pills" role="radiogroup" aria-label={zh.setupMirrorLabel}>
              <For each={MIRROR_OPTIONS}>
                {(opt) => (
                  <button
                    type="button"
                    role="radio"
                    aria-checked={mirrorDraft() === opt.value}
                    class="brs-mirror-btn"
                    classList={{ "is-active": mirrorDraft() === opt.value }}
                    disabled={busy() === "install"}
                    onClick={() => {
                      setMirrorDraft(opt.value);
                      if (opt.value === "custom") setAdvancedOpen(true);
                    }}
                  >
                    {opt.label}
                  </button>
                )}
              </For>
            </div>
          </div>

          <div class="brs-advanced">
            <button
              type="button"
              class="brs-advanced-toggle"
              aria-expanded={advancedOpen()}
              onClick={() => setAdvancedOpen((prev) => !prev)}
            >
              <Show when={advancedOpen()} fallback={<ChevronRight size={ICON_SIZE.xs} />}>
                <ChevronDown size={ICON_SIZE.xs} />
              </Show>
              <span>{zh.setupAdvancedToggle}</span>
            </button>
            <Show when={advancedOpen()}>
              <div class="brs-advanced-fields">
                <Field
                  label={zh.setupCustomMirrorLabel}
                  hint={zh.setupCustomMirrorHint}
                  error={
                    !mirrorValidation().valid
                      ? "请输入有效的 http:// 或 https:// 地址"
                      : undefined
                  }
                >
                  <Input
                    size="sm"
                    placeholder={zh.setupCustomMirrorPlaceholder}
                    value={customBaseDraft()}
                    invalid={!mirrorValidation().valid}
                    disabled={busy() === "install"}
                    onInput={(e) => setCustomBaseDraft(e.currentTarget.value)}
                  />
                </Field>
                <Field
                  label={zh.setupProxyLabel}
                  hint={zh.setupProxyHint}
                  error={
                    !proxyValidation().valid
                      ? "仅支持 http://、https://、socks5:// 或 socks5h://"
                      : undefined
                  }
                >
                  <Input
                    size="sm"
                    placeholder={zh.setupProxyPlaceholder}
                    value={proxyDraft()}
                    invalid={!proxyValidation().valid}
                    disabled={busy() === "install"}
                    onInput={(e) => setProxyDraft(e.currentTarget.value)}
                  />
                </Field>
              </div>
            </Show>
          </div>

          <Show when={phase() !== "installing"}>
            <div class="brs-primary-block" classList={{ "is-embedded": Boolean(props.embedded) }}>
              <Button
                variant="primary"
                size={props.embedded ? "md" : "lg"}
                block={!props.embedded}
                disabled={isBusy()}
                onClick={() => void handleStartInstall()}
              >
                <Download size={props.embedded ? ICON_SIZE.sm : ICON_SIZE.md} />
                {phase() === "error" || phase() === "cancelled"
                  ? zh.setupRetryBtn
                  : zh.setupDownloadBtn(props.status?.pinnedVersion)}
              </Button>
              <Show when={props.embedded}>
                <Button
                  variant="secondary"
                  size="md"
                  loading={busy() === "refresh"}
                  disabled={isBusy()}
                  onClick={() => void handleRecheck()}
                >
                  <RefreshCw size={ICON_SIZE.sm} />
                  {zh.setupRecheckBtn}
                </Button>
              </Show>
              <p class="brs-primary-hint">{zh.setupPrimaryHint}</p>
            </div>
          </Show>

          <Show when={progress()}>
            {(p) => (
              <div class="brs-progress" role="status" aria-live="polite">
                <div class="brs-progress-head">
                  <div class="brs-progress-title">
                    <strong class="brs-progress-stage">
                      {installStageLabel(p().stage)}
                    </strong>
                    <Show when={p().sourceLabel}>
                      {(src) => <Badge tone="accent">{src()}</Badge>}
                    </Show>
                    <Show when={(p().resumedBytes ?? 0) > 0}>
                      <Badge tone="muted">
                        {zh.setupResumedTag(formatBytes(p().resumedBytes!))}
                      </Badge>
                    </Show>
                  </div>
                  <span class="brs-progress-metrics">
                    <Show when={p().downloadedBytes > 0 || p().totalBytes}>
                      {formatBytes(p().downloadedBytes)}
                      <Show when={p().totalBytes}>
                        {(total) => ` / ${formatBytes(total())}`}
                      </Show>
                    </Show>
                    <Show when={p().percent != null}>
                      {` · ${Math.round(p().percent!)}%`}
                    </Show>
                  </span>
                </div>

                <div class="ag-progress-track">
                  <div
                    class="ag-progress-fill"
                    classList={{
                      indeterminate:
                        p().percent == null &&
                        p().stage !== "ready" &&
                        p().stage !== "cancelled" &&
                        p().stage !== "error",
                    }}
                    style={{
                      width:
                        p().stage === "ready"
                          ? "100%"
                          : p().percent != null
                            ? `${Math.min(100, Math.max(2, p().percent!))}%`
                            : undefined,
                    }}
                  />
                </div>

                <div class="brs-progress-foot">
                  <span class="brs-progress-msg">
                    {[speedLabel(), etaLabel(), p().message].filter(Boolean).join(" · ")}
                  </span>
                  <Show when={phase() === "installing"}>
                    <Button
                      variant="secondary"
                      size="sm"
                      loading={busy() === "cancel"}
                      onClick={() => void handleCancelInstall()}
                    >
                      <X size={ICON_SIZE.xs} />
                      {zh.setupCancelBtn}
                    </Button>
                  </Show>
                </div>
              </div>
            )}
          </Show>

          <Show when={displayError()}>
            {(errMsg) => (
              <div class="brs-error-note" role="alert">
                <span>{errMsg()}</span>
                <Show when={mirrorDraft() !== "npmmirror"}>
                  <Button
                    variant="secondary"
                    size="sm"
                    disabled={isBusy()}
                    onClick={() => void handleStartInstall("npmmirror")}
                  >
                    {zh.setupRetryMirrorBtn}
                  </Button>
                </Show>
              </div>
            )}
          </Show>

          <Show when={!props.embedded}>
            <div class="brs-secondary-row">
              <Show when={props.onSwitchToNative}>
                <Button
                  variant="secondary"
                  size="sm"
                  disabled={busy() === "install"}
                  onClick={() => props.onSwitchToNative?.()}
                >
                  <Globe size={ICON_SIZE.xs} />
                  {zh.backToNativeEngineBtn}
                </Button>
              </Show>
              <Show when={props.onOpenSettings}>
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={busy() === "install"}
                  onClick={() => props.onOpenSettings?.()}
                >
                  <SlidersHorizontal size={ICON_SIZE.xs} />
                  {zh.setupCustomPathLink}
                </Button>
              </Show>
              <Button
                variant="ghost"
                size="sm"
                loading={busy() === "refresh"}
                disabled={isBusy()}
                onClick={() => void handleRecheck()}
              >
                <RefreshCw size={ICON_SIZE.xs} />
                {zh.setupRecheckBtn}
              </Button>
            </div>
          </Show>
        </Show>
      </Show>
    </>
  );

  return (
    <Show
      when={!props.embedded}
      fallback={
        <div class="brs-embedded" aria-label={zh.setupAriaLabel}>
          {bodyContent()}
        </div>
      }
    >
      <div class="brs-stage">
        <Card variant="default" class="brs-card" aria-label={zh.setupAriaLabel}>
          {bodyContent()}
        </Card>
      </div>
    </Show>
  );
}
