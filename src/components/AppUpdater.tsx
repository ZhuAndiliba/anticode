import { invoke } from "@tauri-apps/api/core";
import { relaunch } from "@tauri-apps/plugin-process";
import { check, type Update } from "@tauri-apps/plugin-updater";
import { CircleArrowUp, Download, ExternalLink, RefreshCw } from "lucide-solid";
import { Show, createSignal, onMount } from "solid-js";
import { appUpdate as t, appUpdaterText as zh, messages } from "../locales/zh-CN";
import { isBackdropClick } from "../lib/dialog";
import { restoreOverlayFocus } from "../lib/overlayFocus";
import { MarkdownMessage } from "./MarkdownMessage";
import {
  resolveUpdateCheck,
  shouldSurfaceUpdaterStatus,
  type FallbackUpdateCheck,
  type ManualUpdateInfo,
} from "../lib/updaterFallback";

const [sharedUpdate, setSharedUpdate] = createSignal<Update>();
const [sharedManualUpdate, setSharedManualUpdate] = createSignal<ManualUpdateInfo>();
const [sharedStage, setSharedStage] = createSignal<"checking" | "downloading" | "installing">();
const [sharedMessage, setSharedMessage] = createSignal("");
const [sharedCheckFailed, setSharedCheckFailed] = createSignal(false);
const [sharedPercent, setSharedPercent] = createSignal<number>();
let autoCheckStarted = false;

export function AppUpdater(props: { variant?: "icon" | "panel"; autoCheck?: boolean } = {}) {
  let dialog!: HTMLDialogElement;
  let dialogTrigger: HTMLElement | null = null;
  const update = sharedUpdate;
  const setUpdate = setSharedUpdate;
  const manualUpdate = sharedManualUpdate;
  const setManualUpdate = setSharedManualUpdate;
  const stage = sharedStage;
  const setStage = setSharedStage;
  const message = sharedMessage;
  const setMessage = setSharedMessage;
  const checkFailed = sharedCheckFailed;
  const setCheckFailed = setSharedCheckFailed;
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
    if (stage()) return;
    if (!force && (update() || manualUpdate())) return;
    setMessage("");
    setCheckFailed(false);
    if (force) {
      setUpdate(undefined);
      setManualUpdate(undefined);
    }
    setStage("checking");
    try {
      const outcome = await resolveUpdateCheck({
        checkSigned: () => check({ timeout: 8_000 }),
        checkFallback: () => invoke<FallbackUpdateCheck>("check_github_release_fallback"),
        currentVersion: messages.brand.version,
      });
      const surface = shouldSurfaceUpdaterStatus({
        manual,
        isPanel: isPanel(),
        dialogOpen: Boolean(dialog?.open),
      });
      if (outcome.kind === "signed") {
        setManualUpdate(undefined);
        setUpdate(outcome.update);
        open();
      } else if (outcome.kind === "manual") {
        setManualUpdate(outcome.update);
      } else if (outcome.kind === "upToDate") {
        setManualUpdate(undefined);
        if (surface) setMessage(t.currentVersion(outcome.version));
      } else if (surface) {
        setCheckFailed(true);
        setMessage(outcome.detail || t.checkError);
      }
    } finally {
      setStage(undefined);
    }
  }

  async function install(candidate: Update) {
    if (stage()) return;
    setMessage("");
    setPercent(undefined);
    setStage("downloading");
    let downloaded = 0;
    let total = 0;
    try {
      await candidate.downloadAndInstall((event) => {
        if (event.event === "Started") {
          total = event.data.contentLength ?? 0;
        } else if (event.event === "Progress") {
          downloaded += event.data.chunkLength;
          if (total) setPercent(Math.min(100, Math.round(100 * downloaded / total)));
        } else {
          setStage("installing");
        }
      });
      await relaunch();
    } catch {
      setMessage(t.installError);
      setStage(undefined);
    }
  }

  const installing = () => stage() === "downloading" || stage() === "installing";
  const hasAnyUpdate = () => Boolean(update() || manualUpdate());

  const iconTitle = () => {
    const signed = update();
    if (signed) return t.available(signed.version);
    const manual = manualUpdate();
    if (manual) return t.manualAvailable(manual.version);
    return t.check;
  };

  onMount(() => {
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
              <strong>{zh.strong}{messages.brand.version}</strong>
              <span class="updater-panel-sub">
                {update()
                  ? t.available(update()!.version)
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
                            <ExternalLink size={13} />
                            {t.openReleases}
                          </button>
                        </Show>
                        <button
                          type="button"
                          class="secondary"
                          disabled={!!stage()}
                          onClick={() => void checkForUpdate(true, true)}
                        >
                          <RefreshCw size={13} classList={{ spin: stage() === "checking" }} />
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
                          <ExternalLink size={13} />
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
                          <RefreshCw size={13} classList={{ spin: stage() === "checking" }} />
                        </button>
                      </>
                    )}
                  </Show>
                }
              >
                {(candidate) => (
                  <button
                    type="button"
                    class="primary"
                    disabled={installing()}
                    onClick={() => void install(candidate())}
                  >
                    <Download size={13} />
                    {installing() ? t[stage()!] : t.install}
                  </button>
                )}
              </Show>
            </div>
          </div>
          <Show when={stage() === "downloading"}>
            <ProgressBar />
          </Show>
          <Show when={manualUpdate() && message()}>
            <p class="updater-panel-sub" aria-live="polite">{message()}</p>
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
          <CircleArrowUp size={13} />
        </button>
        <dialog
          class="dialog"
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
              ? t.available(update()!.version)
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
            <button type="button" class="secondary" disabled={installing()} onClick={() => dialog.close()}>
              {t.close}
            </button>
            <Show when={!installing()}>
              <button
                type="button"
                class="secondary"
                disabled={stage() === "checking"}
                onClick={() => void checkForUpdate(true, true)}
              >
                <RefreshCw size={13} classList={{ spin: stage() === "checking" }} />
                {stage() === "checking" ? t.checking : t.recheck}
              </button>
            </Show>
            <Show when={!update() && !manualUpdate() && checkFailed()}>
              <button
                type="button"
                class="primary"
                onClick={() => void openReleasePage()}
              >
                <ExternalLink size={13} />
                {t.openReleases}
              </button>
            </Show>
            <Show when={update()}>
              {(candidate) => (
                <button type="button" class="primary" disabled={installing()} onClick={() => void install(candidate())}>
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
                <ExternalLink size={13} />
                {t.downloadRelease}
              </button>
            </Show>
          </div>
        </dialog>
      </>
    </Show>
  );
}
