import { AlertTriangle, Info, ShieldAlert, X } from "lucide-solid";
import { createSignal, Match, onCleanup, Show, Switch, type JSX } from "solid-js";
import "./ConfirmDialog.css";
import { commonText, confirmDialogText as zh } from "../locales/zh-CN";
import { restoreOverlayFocus } from "../lib/overlayFocus";

export type ConfirmOptions = {
  title: string;
  message: string;
  confirmLabel?: string;
  cancelLabel?: string;
  tone?: "default" | "danger" | "warn";
};

type PendingConfirm = {
  id: number;
  options: ConfirmOptions;
  trigger: HTMLElement | null;
  resolve: (confirmed: boolean) => void;
};

let nextConfirmId = 1;
const queue: PendingConfirm[] = [];
const [activeConfirm, setActiveConfirm] = createSignal<PendingConfirm | null>(null);

function pumpQueue(): void {
  if (activeConfirm() !== null) return;
  const next = queue.shift() ?? null;
  if (next) {
    setActiveConfirm(next);
  }
}

export function askConfirm(options: ConfirmOptions): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    queue.push({
      id: nextConfirmId++,
      options,
      trigger: document.activeElement instanceof HTMLElement ? document.activeElement : null,
      resolve,
    });
    pumpQueue();
  });
}

export function ConfirmDialogHost(): JSX.Element {
  let cancelBtnRef: HTMLButtonElement | undefined;
  let confirmBtnRef: HTMLButtonElement | undefined;
  let dialogRef: HTMLDialogElement | undefined;

  function settle(confirmed: boolean): void {
    const current = activeConfirm();
    if (!current) return;
    dialogRef?.close();
    setActiveConfirm(null);
    restoreOverlayFocus(current.trigger);
    current.resolve(confirmed);
    queueMicrotask(pumpQueue);
  }

  onCleanup(() => {
    const current = activeConfirm();
    if (current) {
      setActiveConfirm(null);
      current.resolve(false);
    }
    while (queue.length > 0) {
      queue.shift()?.resolve(false);
    }
  });

  return (
    <Show when={activeConfirm()} keyed>
      {(item) => {
        const tone = item.options.tone ?? "default";
        const confirmLabel = item.options.confirmLabel ?? zh.confirmLabel;
        const cancelLabel = item.options.cancelLabel ?? commonText.cancel;
        const titleId = `ag-confirm-title-${item.id}`;
        const descId = `ag-confirm-desc-${item.id}`;

        return (
          <dialog
            class="ag-confirm-dialog"
            classList={{
              "is-danger": tone === "danger",
              "is-warn": tone === "warn",
            }}
            aria-labelledby={titleId}
            aria-describedby={descId}
            ref={(el) => {
              dialogRef = el;
              queueMicrotask(() => {
                if (!el.isConnected) return;
                if (!el.open) el.showModal();
                // Focus cancel on destructive prompts to prevent accidental Enter confirmation.
                const target = tone === "danger" ? cancelBtnRef : confirmBtnRef;
                target?.focus();
              });
            }}
            onCancel={(event) => {
              event.preventDefault();
              settle(false);
            }}
            onClick={(event) => {
              if (event.target === event.currentTarget) {
                settle(false);
              }
            }}
          >
            <div class="ag-confirm-surface">
              <div class="ag-confirm-top">
                <div
                  class="ag-confirm-emblem"
                  classList={{
                    "tone-default": tone === "default",
                    "tone-warn": tone === "warn",
                    "tone-danger": tone === "danger",
                  }}
                  aria-hidden="true"
                >
                  <Switch fallback={<Info size={20} />}>
                    <Match when={tone === "danger"}>
                      <AlertTriangle size={20} />
                    </Match>
                    <Match when={tone === "warn"}>
                      <ShieldAlert size={20} />
                    </Match>
                  </Switch>
                </div>

                <button
                  type="button"
                  class="ag-confirm-close"
                  title={commonText.close}
                  aria-label={commonText.close}
                  onClick={() => settle(false)}
                >
                  <X size={16} />
                </button>
              </div>

              <h2 id={titleId} class="ag-confirm-title">
                {item.options.title}
              </h2>
              <p id={descId} class="ag-confirm-message">
                {item.options.message}
              </p>

              <div class="ag-confirm-actions">
                <button
                  ref={(el) => {
                    cancelBtnRef = el;
                  }}
                  type="button"
                  class="ag-confirm-btn ag-confirm-cancel"
                  onClick={() => settle(false)}
                >
                  {cancelLabel}
                </button>
                <button
                  ref={(el) => {
                    confirmBtnRef = el;
                  }}
                  type="button"
                  class="ag-confirm-btn ag-confirm-submit"
                  classList={{
                    "tone-default": tone === "default",
                    "tone-warn": tone === "warn",
                    "tone-danger": tone === "danger",
                  }}
                  onClick={() => settle(true)}
                >
                  {confirmLabel}
                </button>
              </div>
            </div>
          </dialog>
        );
      }}
    </Show>
  );
}
