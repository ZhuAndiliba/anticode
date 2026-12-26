import { AlertTriangle, Info, ShieldAlert, X } from "lucide-solid";
import { createSignal, Match, onCleanup, Show, Switch, type JSX } from "solid-js";
import "./ConfirmDialog.css";
import { commonText, confirmDialogText as zh } from "../locales/zh-CN";
import { restoreOverlayFocus } from "../lib/overlayFocus";
import { Button, ICON_SIZE, IconButton } from "./ui";

export type ConfirmOptions = {
  title: string;
  message: string;
  confirmLabel?: string;
  cancelLabel?: string;
  tone?: "default" | "danger" | "warn";
};

type ConfirmChoice = "confirm" | "cancel" | "alternative";
type ChoiceOptions = ConfirmOptions & { alternativeLabel: string };

type PendingConfirm = {
  id: number;
  options: ConfirmOptions & { alternativeLabel?: string };
  trigger: HTMLElement | null;
  resolve: (choice: ConfirmChoice) => void;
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

export async function askConfirm(options: ConfirmOptions): Promise<boolean> {
  return await enqueueConfirm(options) === "confirm";
}

export function askConfirmChoice(options: ChoiceOptions): Promise<ConfirmChoice> {
  return enqueueConfirm(options);
}

function enqueueConfirm(options: PendingConfirm["options"]): Promise<ConfirmChoice> {
  return new Promise<ConfirmChoice>((resolve) => {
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

  function settle(choice: ConfirmChoice): void {
    const current = activeConfirm();
    if (!current) return;
    dialogRef?.close();
    setActiveConfirm(null);
    restoreOverlayFocus(current.trigger);
    current.resolve(choice);
    queueMicrotask(pumpQueue);
  }

  onCleanup(() => {
    const current = activeConfirm();
    if (current) {
      setActiveConfirm(null);
      current.resolve("cancel");
    }
    while (queue.length > 0) {
      queue.shift()?.resolve("cancel");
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
            class="ag-modal ag-modal--sm ag-confirm-dialog"
            data-ag-overlay="fullscreen"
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
                const target = tone === "danger" || item.options.alternativeLabel ? cancelBtnRef : confirmBtnRef;
                target?.focus();
              });
            }}
            onCancel={(event) => {
              event.preventDefault();
              settle("cancel");
            }}
            onMouseDown={(event) => {
              if (event.target === event.currentTarget) {
                settle("cancel");
              }
            }}
          >
            <div class="ag-modal-header ag-confirm-header">
              <div class="ag-confirm-head-main">
                <div
                  class="ag-confirm-emblem"
                  classList={{
                    "tone-default": tone === "default",
                    "tone-warn": tone === "warn",
                    "tone-danger": tone === "danger",
                  }}
                  aria-hidden="true"
                >
                  <Switch fallback={<Info size={ICON_SIZE.lg} />}>
                    <Match when={tone === "danger"}>
                      <AlertTriangle size={ICON_SIZE.lg} />
                    </Match>
                    <Match when={tone === "warn"}>
                      <ShieldAlert size={ICON_SIZE.lg} />
                    </Match>
                  </Switch>
                </div>

                <div class="ag-modal-heading">
                  <h2 id={titleId} class="ag-modal-title">
                    {item.options.title}
                  </h2>
                </div>
              </div>

              <IconButton
                size="md"
                variant="ghost"
                label={commonText.close}
                onClick={() => settle("cancel")}
              >
                <X size={ICON_SIZE.md} />
              </IconButton>
            </div>

            <div class="ag-modal-body ag-confirm-body">
              <p id={descId} class="ag-confirm-message">
                {item.options.message}
              </p>
            </div>

            <div
              class="ag-modal-footer ag-confirm-actions"
              classList={{ "has-alternative": !!item.options.alternativeLabel }}
            >
              <Show when={item.options.alternativeLabel}>
                <Button
                  size="lg"
                  variant="danger"
                  onClick={() => settle("alternative")}
                >
                  {item.options.alternativeLabel}
                </Button>
              </Show>
              <Button
                ref={(el) => {
                  cancelBtnRef = el;
                }}
                size="lg"
                variant="secondary"
                onClick={() => settle("cancel")}
              >
                {cancelLabel}
              </Button>
              <Button
                ref={(el) => {
                  confirmBtnRef = el;
                }}
                size="lg"
                variant={tone === "danger" ? "danger" : "primary"}
                class={
                  tone === "danger"
                    ? "ag-confirm-submit-danger"
                    : tone === "warn"
                      ? "ag-confirm-submit-warn"
                      : undefined
                }
                onClick={() => settle("confirm")}
              >
                {confirmLabel}
              </Button>
            </div>
          </dialog>
        );
      }}
    </Show>
  );
}
