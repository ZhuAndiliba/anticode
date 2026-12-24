import { X } from "lucide-solid";
import { createEffect, createUniqueId, mergeProps, onCleanup, Show, type JSX } from "solid-js";
import { Portal } from "solid-js/web";
import {
  captureOverlayTrigger,
  isTopmostModal,
  restoreOverlayFocus,
  trapOverlayTab,
  type FocusTarget,
} from "../../lib/overlayFocus";
import { commonText } from "../../locales/zh-CN";
import { IconButton } from "./Button";
import { ICON_SIZE } from "./iconSize";

export type ModalSize = "sm" | "md" | "lg" | "xl";

export type ModalShellProps = {
  open: boolean;
  onClose?: () => void;
  size?: ModalSize;
  title?: JSX.Element;
  subtitle?: JSX.Element;
  header?: JSX.Element;
  footer?: JSX.Element;
  children?: JSX.Element;
  closeOnBackdrop?: boolean;
  closeOnEscape?: boolean;
  showCloseButton?: boolean;
  closeLabel?: string;
  ariaLabel?: string;
  ariaLabelledBy?: string;
  ariaDescribedBy?: string;
  initialFocusRef?: () => HTMLElement | undefined;
  backdropClass?: string;
  modalClass?: string;
  bodyClass?: string;
};

export function ModalShell(rawProps: ModalShellProps): JSX.Element {
  const props = mergeProps(
    {
      size: "md" as ModalSize,
      closeOnBackdrop: true,
      closeOnEscape: true,
    },
    rawProps,
  );

  const generatedTitleId = createUniqueId();
  let dialogRef: HTMLDivElement | undefined;
  let savedTrigger: FocusTarget | null = null;
  let disposed = false;

  onCleanup(() => {
    disposed = true;
  });

  const titleId = () => props.ariaLabelledBy ?? (props.title ? generatedTitleId : undefined);
  const canShowClose = () => (props.showCloseButton ?? Boolean(props.onClose)) && Boolean(props.onClose);

  createEffect(() => {
    if (!props.open) return;

    savedTrigger = captureOverlayTrigger(savedTrigger, dialogRef);
    queueMicrotask(() => {
      if (disposed || !props.open || !dialogRef || !isTopmostModal(dialogRef)) return;
      const preferred = props.initialFocusRef?.();
      restoreOverlayFocus(preferred ?? dialogRef);
    });

    const handleKeyDown = (event: KeyboardEvent) => {
      if (
        event.defaultPrevented
        || event.isComposing
        || event.keyCode === 229
        || !dialogRef
        || !isTopmostModal(dialogRef)
      ) {
        return;
      }
      if (event.key === "Escape") {
        if (document.querySelector(".ag-select-popover")) {
          return;
        }
        if (props.closeOnEscape && props.onClose) {
          event.preventDefault();
          props.onClose();
        }
        return;
      }
      trapOverlayTab(event, dialogRef);
    };

    window.addEventListener("keydown", handleKeyDown, true);
    onCleanup(() => {
      window.removeEventListener("keydown", handleKeyDown, true);
      queueMicrotask(() => {
        if (disposed || !props.open) {
          const trigger = savedTrigger;
          savedTrigger = null;
          restoreOverlayFocus(trigger);
        }
      });
    });
  });

  return (
    <Show when={props.open}>
      <Portal>
        <div
          class={props.backdropClass ? `ag-modal-backdrop ${props.backdropClass}` : "ag-modal-backdrop"}
          onMouseDown={(event) => {
            if (event.target === event.currentTarget && props.closeOnBackdrop && props.onClose) {
              props.onClose();
            }
          }}
        >
          <div
            ref={(el) => {
              dialogRef = el;
            }}
            role="dialog"
            aria-modal="true"
            aria-label={props.ariaLabel}
            aria-labelledby={titleId()}
            aria-describedby={props.ariaDescribedBy}
            tabIndex={-1}
            class={
              props.modalClass
                ? `ag-modal ag-modal--${props.size} ${props.modalClass}`
                : `ag-modal ag-modal--${props.size}`
            }
          >
            <Show
              when={props.header}
              fallback={
                <Show when={props.title || props.subtitle || canShowClose()}>
                  <div class="ag-modal-header">
                    <div class="ag-modal-heading">
                      <Show when={props.title}>
                        <h2 id={titleId()} class="ag-modal-title">
                          {props.title}
                        </h2>
                      </Show>
                      <Show when={props.subtitle}>
                        <p class="ag-modal-subtitle">{props.subtitle}</p>
                      </Show>
                    </div>
                    <Show when={canShowClose()}>
                      <IconButton
                        size="md"
                        variant="ghost"
                        label={props.closeLabel ?? commonText.close}
                        onClick={() => props.onClose?.()}
                      >
                        <X size={ICON_SIZE.md} />
                      </IconButton>
                    </Show>
                  </div>
                </Show>
              }
            >
              <div class="ag-modal-header">{props.header}</div>
            </Show>

            <div class={props.bodyClass ? `ag-modal-body ${props.bodyClass}` : "ag-modal-body"}>
              {props.children}
            </div>

            <Show when={props.footer}>
              <div class="ag-modal-footer">{props.footer}</div>
            </Show>
          </div>
        </div>
      </Portal>
    </Show>
  );
}
