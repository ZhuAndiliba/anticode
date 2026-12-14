import { relaunch } from "@tauri-apps/plugin-process";
import { check, type Update } from "@tauri-apps/plugin-updater";
import { RefreshCw } from "lucide-solid";
import { Show, createSignal, onMount } from "solid-js";
import { appUpdate as t } from "../locales/zh-CN";

export function AppUpdater() {
  let dialog!: HTMLDialogElement;
  const [update, setUpdate] = createSignal<Update>();
  const [stage, setStage] = createSignal<"checking" | "downloading" | "installing">();
  const [message, setMessage] = createSignal("");
  const [percent, setPercent] = createSignal<number>();

  function open() {
    if (!dialog.open) dialog.showModal();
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
      } else if (dialog.open) {
        setMessage(t.current);
      }
    } catch {
      if (dialog.open) setMessage(t.checkError);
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
  onMount(() => void checkForUpdate(false));
  return (
    <>
      <button class="icon" title={t.check} aria-label={t.check} onClick={() => void checkForUpdate(true)}>
        <RefreshCw size={13} />
      </button>
      <dialog class="dialog" ref={dialog} onCancel={(event) => { if (installing()) event.preventDefault(); }}>
        <h2>{update() ? t.available(update()!.version) : t.check}</h2>
        <Show when={update()?.body}>{(body) => <p class="update-notes">{body()}</p>}</Show>
        <Show when={stage()}>{(status) => <p aria-live="polite">{t[status()]}</p>}</Show>
        <Show when={stage() === "downloading"}>
          <Show when={percent() !== undefined} fallback={<progress max={100} aria-label={t.downloading} />}>
            <progress max={100} value={percent() ?? 0} aria-label={t.downloading} />
          </Show>
        </Show>
        <Show when={message()}>{(text) => <p aria-live="polite">{text()}</p>}</Show>
        <div class="dialog-buttons">
          <button class="secondary" disabled={installing()} onClick={() => dialog.close()}>{t.close}</button>
          <Show when={update()}>{(candidate) => (
            <button class="primary" disabled={installing()} onClick={() => void install(candidate())}>
              {t.install}
            </button>
          )}</Show>
        </div>
      </dialog>
    </>
  );
}
