import { Channel, invoke } from "@tauri-apps/api/core";
import { relaunch } from "@tauri-apps/plugin-process";
import { CircleArrowUp, Download, ExternalLink, RefreshCw } from "lucide-solid";
import { Show, createSignal, onMount } from "solid-js";
import { appUpdate as t, appUpdaterText as zh, messages } from "../locales/zh-CN";
import { isBackdropClick } from "../lib/dialog";
import { restoreOverlayFocus } from "../lib/overlayFocus";
import { normalizeUpdateChannel, type UpdateChannel } from "../types";
import { MarkdownMessage } from "./MarkdownMessage";
import { ICON_SIZE } from "./ui";
import {
  extractUpdaterErrorDetail,
  resolveUpdateCheck,
  shouldSurfaceUpdaterStatus,
  type FallbackUpdateCheck,
  type ManualUpdateInfo,
  type SignedUpdateInfo,
  type UpdateDownloadEvent,
} from "../lib/updaterFallback";

const [sharedUpdate, setSharedUpdate] = createSignal<SignedUpdateInfo>();
const [sharedManualUpdate, setSharedManualUpdate] = createSignal<ManualUpdateInfo>();
const [sharedStage, setSharedStage] = createSignal<"checking" | "downloading" | "installing">();
const [sharedMessage, setSharedMessage] = createSignal("");
const [sharedCheckFailed, setSharedCheckFailed] = createSignal(false);
const [sharedPercent, setSharedPercent] = createSignal<number>();
const [sharedLocalChannel, setSharedLocalChannel] = createSignal<UpdateChannel>("stable");
const [sharedSavingChannel, setSharedSavingChannel] = createSignal(false);
let autoCheckStarted = false;
let latestCheckSeq = 0;

export function currentLocalUpdateChannel(): UpdateChannel {
  return sharedLocalChannel();
}

export function isSavingUpdateChannel(): boolean {
  return sharedSavingChannel();
}

export async function loadLocalUpdateChannel(): Promise<UpdateChannel> {
  try {
    const raw = await invoke<string>("get_local_update_channel");
    const normalized = normalizeUpdateChannel(raw);
    setSharedLocalChannel(normalized);
    return normalized;
  } catch {
    return sharedLocalChannel();
  }
}

export async function switchLocalUpdateChannel(next: UpdateChannel): Promise<boolean> {
  const target = normalizeUpdateChannel(next);
  if (isAppUpdaterInstalling() || sharedSavingChannel()) return false;
  const prev = sharedLocalChannel();
  if (target === prev) return true;
  setSharedSavingChannel(true);
  setSharedLocalChannel(target);
  setSharedMessage("");
  setSharedCheckFailed(false);
  try {
    const saved = await invoke<string>("set_local_update_channel", { channel: target });
    const normalized = normalizeUpdateChannel(saved);
    setSharedLocalChannel(normalized);
    void recheckUpdatesForChannel(normalized);
    return true;
  } catch (err) {
    setSharedLocalChannel(prev);
    const detail = extractUpdaterErrorDetail(err);
    setSharedMessage(detail ? t.switchChannelErrorDetail(detail) : t.switchChannelError);
    return false;
  } finally {
    setSharedSavingChannel(false);
  }
}

export function isAppUpdaterInstalling(): boolean {
  const s = sharedStage();
  return s === "downloading" || s === "installing";
}

async function runSharedUpdateCheck(opts: {
  channel?: UpdateChannel;
  force: boolean;
  surface: boolean;
  onSignedFound?: () => void;
}) {
  if (isAppUpdaterInstalling()) return;
  if (!opts.force && sharedStage() === "checking") return;
  if (!opts.force && (sharedUpdate() || sharedManualUpdate())) return;

  const seq = ++latestCheckSeq;
  setSharedMessage("");
  setSharedCheckFailed(false);
  if (opts.force) {
    setSharedUpdate(undefined);
    setSharedManualUpdate(undefined);
  }
  setSharedStage("checking");

  const channelArg = opts.channel ?? null;
  try {
    const outcome = await resolveUpdateCheck<SignedUpdateInfo>({
      checkSigned: () =>
        invoke<SignedUpdateInfo | null>("check_app_update", {
          channel: channelArg,
          timeoutMs: 10_000,
        }),
      checkFallback: () =>
        invoke<FallbackUpdateCheck>("check_github_release_fallback", {
          channel: channelArg,
        }),
      currentVersion: messages.brand.version,
    });
    if (seq !== latestCheckSeq) return;

    if (outcome.kind === "signed") {
      setSharedManualUpdate(undefined);
      setSharedUpdate(outcome.update);
      opts.onSignedFound?.();
    } else if (outcome.kind === "manual") {
      setSharedManualUpdate(outcome.update);
    } else if (outcome.kind === "upToDate") {
      setSharedManualUpdate(undefined);
      if (opts.surface) {
        setSharedMessage(
          opts.channel
            ? t.currentVersionInChannel(outcome.version, opts.channel)
            : t.currentVersion(outcome.version),
        );
      }
    } else if (opts.surface) {
      setSharedCheckFailed(true);
      setSharedMessage(outcome.detail || t.checkError);
    }
  } finally {
    if (seq === latestCheckSeq && sharedStage() === "checking") {
      setSharedStage(undefined);
    }
  }
}

export async function recheckUpdatesForChannel(channel: UpdateChannel): Promise<void> {
  if (isAppUpdaterInstalling()) return;
  await runSharedUpdateCheck({
    channel,
    force: true,
    surface: true,
  });
}

export function AppUpdater(
  props: { variant?: "icon" | "panel"; autoCheck?: boolean; channel?: UpdateChannel } = {},
) {
  let dialog!: HTMLDialogElement;
  let dialogTrigger: HTMLElement | null = null;
  const update = sharedUpdate;
  const manualUpdate = sharedManualUpdate;
  const stage = sharedStage;
  const setStage = setSharedStage;
  const message = sharedMessage;
  const setMessage = setSharedMessage;
  const checkFailed = sharedCheckFailed;
  const percent = sharedPercent;
  const setPercent = setSharedPercent;

  const isPanel = () => props.variant === "panel";

  function open() {
    if (!isPanel() && dialog && !dialog.open) {
      dialogTrigger = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      dialog.showModal();
    }
  }

  async function openReleasePage(url?: string) {
    try {
      await invoke("open_release_url", { url: url ?? null });
    } catch {
      setMessage(t.openReleaseError);
    }
  }

  async function checkForUpdate(manual: boolean, force = false) {
    if (manual) open();
    const surface = shouldSurfaceUpdaterStatus({
      manual,
      isPanel: isPanel(),
      dialogOpen: Boolean(dialog?.open),
    });
    await runSharedUpdateCheck({
      channel: props.channel,
      force,
      surface,
      onSignedFound: open,
    });
  }

  async function install(candidate: SignedUpdateInfo) {
    if (stage()) return;
    setMessage("");
    setPercent(undefined);
    setStage("downloading");
    let downloaded = 0;
    let total = 0;
    try {
      const onEvent = new Channel<UpdateDownloadEvent>();
      onEvent.onmessage = (event) => {
        if (event.event === "Started") {
          total = event.data.contentLength ?? 0;
        } else if (event.event === "Progress") {
          downloaded += event.data.chunkLength;
          if (total) setPercent(Math.min(100, Math.round((100 * downloaded) / total)));
        } else {
          setStage("installing");
        }
      };
      await invoke("install_app_update", {
        updateId: candidate.updateId,
        onEvent,
      });
      await relaunch();
    } catch {
      setMessage(t.installError);
      setStage(undefined);
    }
  }

  const installing = () => stage() === "downloading" || stage() === "installing";
  const hasAnyUpdate = () => Boolean(update() || manualUpdate());

  const signedLabel = (candidate: SignedUpdateInfo) =>
    t.availableInChannel(candidate.version, candidate.channel);

  const iconTitle = () => {
    const signed = update();
    if (signed) return signedLabel(signed);
    const manual = manualUpdate();
    if (manual) return t.manualAvailable(manual.version);
    return t.check;
  };

  onMount(() => {
    void loadLocalUpdateChannel();
    if (props.autoCheck !== false && !autoCheckStarted) {
      autoCheckStarted = true;
      void checkForUpdate(false);
    }
  });

  function ProgressBar() {
    return (
      <div class="updater-progress">
        <div
          class="ag-progress-track"
          role="progressbar"
          aria-label={t.downloading}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={percent()}
        >
          <div
            class="ag-progress-fill"
            classList={{ indeterminate: percent() === undefined }}
            style={percent() !== undefined ? { width: `${percent()}%` } : undefined}
          />
        </div>
        <Show when={percent() !== undefined}>
          <span>{percent()}%</span>
        </Show>
      </div>
    );
  }

  return (
    <Show
      when={!isPanel()}
      fallback={
        <div class="updater-panel">
          <div class="updater-panel-row">
            <div class="updater-panel-info">
              <div class="updater-panel-title-row">
                <strong>
                  {zh.strong}
                  {messages.brand.version}
                </strong>
                <Show when={(props.channel ?? sharedLocalChannel()) === "dev"}>
                  <span class="ag-badge ag-badge--accent">{t.channelBadgeDev}</span>
                </Show>
              </div>
              <span class="updater-panel-sub">
                {update()
                  ? signedLabel(update()!)
                  : manualUpdate()
                    ? t.manualAvailable(manualUpdate()!.version)
                    : stage()
                      ? t[stage()!]
                      : message() || zh.updaterPanelSub}
              </span>
            </div>
            <div class="updater-panel-actions">
              <Show
                when={update()}
                fallback={
                  <Show
                    when={manualUpdate()}
                    fallback={
                      <>
                        <Show when={checkFailed()}>
                          <button
                            type="button"
                            class="secondary"
                            onClick={() => void openReleasePage()}
                          >
                            <ExternalLink size={ICON_SIZE.sm} />
                            {t.openReleases}
                          </button>
                        </Show>
                        <button
                          type="button"
                          class="secondary"
                          disabled={!!stage()}
                          onClick={() => void checkForUpdate(true, true)}
                        >
                          <RefreshCw size={ICON_SIZE.sm} classList={{ spin: stage() === "checking" }} />
                          {stage() === "checking"
                            ? t.checking
                            : checkFailed()
                              ? t.recheck
                              : t.check}
                        </button>
                      </>
                    }
                  >
                    {(manual) => (
                      <>
                        <button
                          type="button"
                          class="primary"
                          onClick={() => void openReleasePage(manual().releaseUrl)}
                        >
                          <ExternalLink size={ICON_SIZE.sm} />
                          {t.downloadRelease}
                        </button>
                        <button
                          type="button"
                          class="secondary"
                          title={t.check}
                          aria-label={t.check}
                          disabled={!!stage()}
                          onClick={() => void checkForUpdate(true, true)}
                        >
                          <RefreshCw size={ICON_SIZE.sm} classList={{ spin: stage() === "checking" }} />
                        </button>
                      </>
                    )}
                  </Show>
                }
              >
                {(candidate) => (
                  <>
                    <button
                      type="button"
                      class="primary"
                      disabled={installing()}
                      onClick={() => void install(candidate())}
                    >
                      <Download size={ICON_SIZE.sm} />
                      {installing() ? t[stage()!] : t.install}
                    </button>
                    <button
                      type="button"
                      class="secondary"
                      title={t.recheck}
                      aria-label={t.recheck}
                      disabled={!!stage()}
                      onClick={() => void checkForUpdate(true, true)}
                    >
                      <RefreshCw size={ICON_SIZE.sm} classList={{ spin: stage() === "checking" }} />
                    </button>
                  </>
                )}
              </Show>
            </div>
          </div>
          <Show when={stage() === "downloading"}>
            <ProgressBar />
          </Show>
          <Show when={manualUpdate() && message()}>
            <p class="updater-panel-sub" aria-live="polite">
              {message()}
            </p>
          </Show>
          <Show when={update()?.body || manualUpdate()?.notes}>
            {(notes) => (
              <div class="updater-notes">
                <MarkdownMessage text={notes()} />
              </div>
            )}
          </Show>
        </div>
      }
    >
      <>
        <button
          type="button"
          class="icon updater-icon-btn"
          classList={{ "updater-has-update": hasAnyUpdate() }}
          title={iconTitle()}
          aria-label={iconTitle()}
          onClick={() => void checkForUpdate(true)}
        >
          <CircleArrowUp size={ICON_SIZE.sm} />
        </button>
        <dialog
          class="dialog"
          data-ag-overlay="fullscreen"
          ref={dialog}
          onClose={() => {
            const trigger = dialogTrigger;
            dialogTrigger = null;
            restoreOverlayFocus(trigger);
          }}
          onClick={(e) => {
            if (!installing() && isBackdropClick(e)) dialog.close();
          }}
          onCancel={(event) => {
            if (installing()) event.preventDefault();
          }}
        >
          <h2>
            {update()
              ? signedLabel(update()!)
              : manualUpdate()
                ? t.available(manualUpdate()!.version)
                : t.check}
          </h2>
          <Show when={manualUpdate()}>
            {(manual) => <p aria-live="polite">{t.manualAvailable(manual().version)}</p>}
          </Show>
          <Show when={update()?.body || manualUpdate()?.notes}>
            {(notes) => (
              <div class="update-notes">
                <MarkdownMessage text={notes()} />
              </div>
            )}
          </Show>
          <Show when={stage()}>{(status) => <p aria-live="polite">{t[status()]}</p>}</Show>
          <Show when={stage() === "downloading"}>
            <ProgressBar />
          </Show>
          <Show when={message()}>{(text) => <p aria-live="polite">{text()}</p>}</Show>
          <div class="dialog-buttons">
            <button
              type="button"
              class="secondary"
              disabled={installing()}
              onClick={() => dialog.close()}
            >
              {t.close}
            </button>
            <Show when={!installing()}>
              <button
                type="button"
                class="secondary"
                disabled={stage() === "checking"}
                onClick={() => void checkForUpdate(true, true)}
              >
                <RefreshCw size={ICON_SIZE.sm} classList={{ spin: stage() === "checking" }} />
                {stage() === "checking" ? t.checking : t.recheck}
              </button>
            </Show>
            <Show when={!update() && !manualUpdate() && checkFailed()}>
              <button
                type="button"
                class="primary"
                onClick={() => void openReleasePage()}
              >
                <ExternalLink size={ICON_SIZE.sm} />
                {t.openReleases}
              </button>
            </Show>
            <Show when={update()}>
              {(candidate) => (
                <button
                  type="button"
                  class="primary"
                  disabled={installing()}
                  onClick={() => void install(candidate())}
                >
                  {t.install}
                </button>
              )}
            </Show>
            <Show when={!update() && manualUpdate()}>
              <button
                type="button"
                class="primary"
                onClick={() => void openReleasePage(manualUpdate()?.releaseUrl)}
              >
                <ExternalLink size={ICON_SIZE.sm} />
                {t.downloadRelease}
              </button>
            </Show>
          </div>
        </dialog>
      </>
    </Show>
  );
}
