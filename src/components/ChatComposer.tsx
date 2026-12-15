import { ArrowUp, MessageSquare, Sparkles, Square } from "lucide-solid";
import { Show, createEffect, createMemo, onMount, type JSX } from "solid-js";
import { CustomSelect, type SelectOption } from "./CustomSelect";
import "./ChatComposer.css";

export type ComposerModel = {
  id: string;
  label: string;
};

const MIN_TEXTAREA_HEIGHT = 44;
const MAX_TEXTAREA_HEIGHT = 200;

export function ChatComposer(props: {
  value: string;
  onInput: (val: string) => void;
  onSend: () => void;
  onStop: () => void;
  disabled: boolean;
  canSend: boolean;
  pending: boolean;
  stopping: boolean;
  models: readonly ComposerModel[];
  selectedModel: string;
  onSelectModel: (id: string) => void;
  placeholder: string;
  inputAriaLabel: string;
  modelAriaLabel: string;
  loadingModelsLabel: string;
  sendLabel: string;
  stopLabel: string;
  stoppingLabel: string;
  connectionModeLabel: string;
  hostLabel?: string;
  enterHintLabel: string;
  resumedBadge?: string;
  inputRef?: (el: HTMLTextAreaElement) => void;
}): JSX.Element {
  let textareaEl: HTMLTextAreaElement | undefined;

  const modelOptions = createMemo<SelectOption[]>(() =>
    props.models.map((m) => ({
      value: m.id,
      label: m.label,
    })),
  );

  function syncTextareaHeight() {
    if (!textareaEl) return;
    textareaEl.style.height = "auto";
    const scrollH = textareaEl.scrollHeight;
    const clamped = Math.max(MIN_TEXTAREA_HEIGHT, Math.min(scrollH, MAX_TEXTAREA_HEIGHT));
    textareaEl.style.height = `${clamped}px`;
    textareaEl.style.overflowY = scrollH > MAX_TEXTAREA_HEIGHT ? "auto" : "hidden";
  }

  onMount(() => {
    syncTextareaHeight();
  });

  createEffect(() => {
    // Re-measure whenever external or typed value changes (including starter prompt fills & clear after send)
    void props.value;
    syncTextareaHeight();
  });

  function handleSubmit(event: SubmitEvent) {
    event.preventDefault();
    if (props.disabled || props.pending || !props.canSend) return;
    props.onSend();
  }

  function handleKeyDown(event: KeyboardEvent) {
    if (event.key === "Enter" && !event.shiftKey && !event.isComposing && event.keyCode !== 229) {
      event.preventDefault();
      if (!props.disabled && !props.pending && props.canSend) {
        props.onSend();
      }
    }
  }

  return (
    <div class="chat-composer-shell">
      <form
        class="chat-composer-card"
        classList={{
          "is-disabled": props.disabled,
          "is-pending": props.pending,
        }}
        onSubmit={handleSubmit}
      >
        <textarea
          ref={(el) => {
            textareaEl = el;
            props.inputRef?.(el);
          }}
          class="chat-composer-input"
          rows={1}
          aria-label={props.inputAriaLabel}
          placeholder={props.placeholder}
          disabled={props.disabled}
          value={props.value}
          onInput={(event) => {
            props.onInput(event.currentTarget.value);
            syncTextareaHeight();
          }}
          onKeyDown={handleKeyDown}
        />

        <div class="chat-composer-bar">
          <div class="chat-composer-left">
            <CustomSelect
              class="chat-composer-model-select"
              placement="up"
              compact
              leadingIcon={<Sparkles size={13} />}
              ariaLabel={props.modelAriaLabel}
              placeholder={props.loadingModelsLabel}
              disabled={props.models.length === 0}
              value={props.selectedModel}
              options={modelOptions()}
              onChange={(id) => props.onSelectModel(id)}
            />
          </div>

          <div class="chat-composer-right">
            <Show
              when={props.pending}
              fallback={
                <button
                  type="submit"
                  class="chat-composer-send"
                  title={props.sendLabel}
                  aria-label={props.sendLabel}
                  disabled={props.disabled || !props.canSend}
                >
                  <ArrowUp size={16} strokeWidth={2.25} />
                </button>
              }
            >
              <button
                type="button"
                class="chat-composer-stop"
                disabled={props.stopping}
                onClick={() => props.onStop()}
                title={props.stopping ? props.stoppingLabel : props.stopLabel}
                aria-label={props.stopping ? props.stoppingLabel : props.stopLabel}
              >
                <Square size={11} fill="currentColor" />
                <span>{props.stopping ? props.stoppingLabel : props.stopLabel}</span>
              </button>
            </Show>
          </div>
        </div>
      </form>

      <div class="chat-composer-footer">
        <span class="chat-composer-mode-pill">{props.connectionModeLabel}</span>

        <Show when={props.hostLabel}>
          <span class="chat-composer-sep" aria-hidden="true" />
          <span class="chat-composer-host" title={props.hostLabel}>
            {props.hostLabel}
          </span>
        </Show>

        <span class="chat-composer-sep" aria-hidden="true" />
        <span class="chat-composer-hint">{props.enterHintLabel}</span>

        <Show when={props.resumedBadge}>
          <span class="chat-composer-sep" aria-hidden="true" />
          <span class="chat-composer-resumed">
            <MessageSquare size={11} />
            <span>{props.resumedBadge}</span>
          </span>
        </Show>
      </div>
    </div>
  );
}
