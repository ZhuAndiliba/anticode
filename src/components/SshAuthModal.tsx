import { Eye, EyeOff, ShieldCheck } from "lucide-solid";
import { For, Show, createEffect, createSignal, createUniqueId } from "solid-js";
import type { SshAuthPromptEvent } from "../types";
import { sshAuthModalText as zh } from "../locales/zh-CN";
import {
  buildInitialAnswers,
  isOtpLikePrompt,
  normalizePromptLabel,
} from "../lib/sshAuth";
import { Badge, Button, Field, ICON_SIZE, IconButton, Input, ModalShell } from "./ui";
import "./SshAuthModal.css";

export type SshAuthModalProps = {
  request: SshAuthPromptEvent | null;
  queuedCount?: number;
  busy?: boolean;
  error?: string;
  onSubmit: (requestId: string, answers: string[]) => void | Promise<void>;
  onCancel: (requestId: string) => void | Promise<void>;
};

export function SshAuthModal(props: SshAuthModalProps) {
  const formId = createUniqueId();
  const [answers, setAnswers] = createSignal<string[]>([]);
  const [revealed, setRevealed] = createSignal<boolean[]>([]);
  let firstInputRef: HTMLInputElement | undefined;

  createEffect(() => {
    const req = props.request;
    if (!req) {
      // Clear sensitive one-time inputs immediately when modal closes.
      setAnswers([]);
      setRevealed([]);
      firstInputRef = undefined;
      return;
    }
    setAnswers(buildInitialAnswers(req.prompts));
    setRevealed(req.prompts.map((field) => field.echo));
  });

  function updateAnswer(index: number, value: string) {
    setAnswers((prev) => {
      const next = prev.slice();
      next[index] = value;
      return next;
    });
  }

  function toggleReveal(index: number) {
    setRevealed((prev) => {
      const next = prev.slice();
      next[index] = !next[index];
      return next;
    });
  }

  function handleSubmit(event: SubmitEvent) {
    event.preventDefault();
    const req = props.request;
    if (!req || props.busy) return;
    const payload = answers().slice();
    // Clear local signals immediately so OTP values are not retained in UI state.
    setAnswers(buildInitialAnswers(req.prompts));
    void props.onSubmit(req.requestId, payload);
  }

  function handleCancel() {
    const req = props.request;
    if (!req || props.busy) return;
    setAnswers([]);
    setRevealed([]);
    void props.onCancel(req.requestId);
  }

  const subtitleText = () => {
    const req = props.request;
    if (!req) return undefined;
    return zh.subtitle(req.hostAlias || req.hostname, req.user, req.hostname, req.port);
  };

  return (
    <ModalShell
      open={Boolean(props.request)}
      onClose={handleCancel}
      size="sm"
      closeOnBackdrop={false}
      closeOnEscape={!props.busy}
      showCloseButton={!props.busy}
      initialFocusRef={() => firstInputRef}
      modalClass="ssh-auth-modal"
      title={
        <span class="ssh-auth-title-row">
          <ShieldCheck size={ICON_SIZE.md} class="ssh-auth-title-icon" aria-hidden="true" />
          <span>{zh.title}</span>
          <Show when={(props.request?.round ?? 1) > 1}>
            <Badge tone="accent">{zh.roundBadge(props.request?.round)}</Badge>
          </Show>
          <Show when={(props.queuedCount ?? 0) > 0}>
            <Badge tone="muted">{zh.queueBadge(props.queuedCount)}</Badge>
          </Show>
        </span>
      }
      subtitle={subtitleText()}
      footer={
        <>
          <Button
            variant="secondary"
            size="md"
            disabled={props.busy}
            onClick={handleCancel}
          >
            {zh.cancel}
          </Button>
          <Button
            type="submit"
            form={formId}
            variant="primary"
            size="md"
            loading={props.busy}
            disabled={props.busy}
          >
            {props.busy ? zh.submitting : zh.submit}
          </Button>
        </>
      }
    >
      <Show when={props.request}>
        {(req) => (
          <form id={formId} class="ssh-auth-form" onSubmit={handleSubmit}>
            <Show when={req().name.trim() || req().instructions.trim()}>
              <div class="ssh-auth-banner">
                <Show when={req().name.trim()}>
                  <div class="ssh-auth-banner-title">{req().name.trim()}</div>
                </Show>
                <Show when={req().instructions.trim()}>
                  <div class="ssh-auth-banner-body">{req().instructions.trim()}</div>
                </Show>
              </div>
            </Show>

            <div class="ssh-auth-fields">
              <For each={req().prompts}>
                {(field, idx) => {
                  const inputId = `${formId}-prompt-${idx()}`;
                  const otpLike = () => isOtpLikePrompt(field.prompt, req().instructions);
                  const isVisible = () => field.echo || Boolean(revealed()[idx()]);
                  const placeholder = () => {
                    if (otpLike()) return zh.otpPlaceholder;
                    return field.echo ? zh.textPlaceholder : zh.secretPlaceholder;
                  };
                  return (
                    <Field
                      htmlFor={inputId}
                      label={normalizePromptLabel(field.prompt, zh.defaultPromptLabel(idx()))}
                    >
                      <div class="ssh-auth-input-wrap">
                        <Input
                          ref={(el) => {
                            if (idx() === 0) firstInputRef = el;
                          }}
                          id={inputId}
                          size="lg"
                          class="ssh-auth-input"
                          classList={{ "has-toggle": !field.echo }}
                          type={isVisible() ? "text" : "password"}
                          autocomplete={otpLike() ? "one-time-code" : "off"}
                          autocapitalize="off"
                          spellcheck={false}
                          disabled={props.busy}
                          placeholder={placeholder()}
                          value={answers()[idx()] ?? ""}
                          onInput={(e) => updateAnswer(idx(), e.currentTarget.value)}
                        />
                        <Show when={!field.echo}>
                          <IconButton
                            size="sm"
                            variant="ghost"
                            class="ssh-auth-reveal-btn"
                            disabled={props.busy}
                            label={isVisible() ? zh.hideInput : zh.showInput}
                            onClick={() => toggleReveal(idx())}
                          >
                            <Show
                              when={isVisible()}
                              fallback={<Eye size={ICON_SIZE.sm} />}
                            >
                              <EyeOff size={ICON_SIZE.sm} />
                            </Show>
                          </IconButton>
                        </Show>
                      </div>
                    </Field>
                  );
                }}
              </For>
            </div>

            <Show when={props.error}>
              <div class="ssh-auth-error" role="alert">
                {props.error}
              </div>
            </Show>

            <p class="ssh-auth-privacy-hint">{zh.privacyHint}</p>
          </form>
        )}
      </Show>
    </ModalShell>
  );
}
