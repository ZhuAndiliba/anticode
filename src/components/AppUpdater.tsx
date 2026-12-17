import { relaunch } from "@tauri-apps/plugin-process";
import { check, type Update } from "@tauri-apps/plugin-updater";
import { CircleArrowUp, Download, RefreshCw } from "lucide-solid";
import { Show, createSignal, onMount } from "solid-js";
import { appUpdate as t, messages } from "../locales/zh-CN";
import { appUpdaterText as zh } from "../locales/zh-CN";
import { isBackdropClick } from "../lib/dialog";
import { restoreOverlayFocus } from "../lib/overlayFocus";

export function AppUpdater(props: { variant?: "icon" | "panel"; autoCheck?: boolean } = {}) {
  let dialog!: HTMLDialogElement;
  let dialogTrigger: HTMLElement | null = null;
  const [update, setUpdate] = createSignal<Update>();
  const [stage, setStage] = createSignal<"checking" | "downloading" | "installing">();
  const [message, setMessage] = createSignal("");
  const [percent, setPercent] = createSignal<number>();

  const isPanel = () => props.variant === "panel";

  function open() {
    if (!isPanel() && dialog && !dialog.open) {
      dialogTrigger = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      dialog.showModal();
    }
  }

  async function checkForUpdate(manual: boolean) {
    if (manual) open();
    if (stage() || update()) return;
    setMessage("");
    setStage("checking");
    try {
      const candidate = await check({ timeout: 15_000 });
      if (candidate) {
        setUpdate(candidate);
        open();
      } else if (isPanel() || dialog?.open) {
        setMessage(t.current);
      }
    } catch {
      if (isPanel() || dialog?.open) setMessage(t.checkError);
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
  onMount(() => {
    if (props.autoCheck !== false) {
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
                  : stage()
                    ? t[stage()!]
                    : message() || zh.updaterPanelSub}
              </span>
            </div>
            <div class="updater-panel-actions">
              <Show
                when={update()}
                fallback={
                  <button
                    type="button"
                    class="secondary"
                    disabled={!!stage()}
                    onClick={() => void checkForUpdate(true)}
                  >
                    <RefreshCw size={13} classList={{ spin: stage() === "checking" }} />
                    {stage() === "checking" ? t.checking : t.check}
                  </button>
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
          <Show when={update()?.body}>
            {(body) => <pre class="updater-notes">{body()}</pre>}
          </Show>
        </div>
      }
    >
      <>
        <button type="button" class="icon" title={t.check} aria-label={t.check} onClick={() => void checkForUpdate(true)}>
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
          <h2>{update() ? t.available(update()!.version) : t.check}</h2>
          <Show when={update()?.body}>{(body) => <p class="update-notes">{body()}</p>}</Show>
          <Show when={stage()}>{(status) => <p aria-live="polite">{t[status()]}</p>}</Show>
          <Show when={stage() === "downloading"}>
            <ProgressBar />
          </Show>
          <Show when={message()}>{(text) => <p aria-live="polite">{text()}</p>}</Show>
          <div class="dialog-buttons">
            <button type="button" class="secondary" disabled={installing()} onClick={() => dialog.close()}>{t.close}</button>
            <Show when={update()}>{(candidate) => (
              <button type="button" class="primary" disabled={installing()} onClick={() => void install(candidate())}>
                {t.install}
              </button>
            )}</Show>
          </div>
        </dialog>
      </>
    </Show>
  );
}
