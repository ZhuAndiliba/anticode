import { invoke } from "../lib/backend";
import { Check, ShieldAlert } from "lucide-solid";
import { For, Index, Show, createEffect, createSignal, onMount } from "solid-js";
import { t } from "../i18n";
import {
  buildAskQuestionResponses,
  canSubmitAskQuestions,
  createAskQuestionDrafts,
  setAskQuestionWriteIn,
  toggleAskQuestionOption,
  toggleAskQuestionSkip,
  type AskQuestionDraft,
  type AskQuestionEntry,
} from "../lib/askQuestion";
import { approvalCardText as zh } from "../locales/zh-CN";
import { supportsBrowserSessionAutoAllow } from "../lib/conversationApproval";
import type { ApprovalPolicy } from "../types";
import { ICON_SIZE } from "./ui";

export type PendingApproval = {
  trajectoryId: string;
  stepIndex: number;
  variant: string;
  title: string;
  detail: string | null;
  commandLine: string | null;
  pathUri: string | null;
  supportsScope: boolean;
  questions?: AskQuestionEntry[];
  permissionAction?: string | null;
  shellName?: string | null;
  mcpServer?: string | null;
  mcpTool?: string | null;
  targetUrl?: string | null;
};

type Scope = keyof typeof t.approval.scopes;
const scopes = Object.keys(t.approval.scopes) as Scope[];
const widerScopes = scopes.filter((value) => value !== "PERMISSION_SCOPE_ONCE");

export const approvalKey = (approval: PendingApproval) =>
  JSON.stringify([approval.trajectoryId, approval.stepIndex, approval.variant]);

export function ApprovalCard(props: {
  host: string;
  project: string;
  cascadeId?: string;
  approval: PendingApproval;
  effectiveApprovalPolicy?: ApprovalPolicy;
  browserSessionAutoAllow?: boolean;
  onEnableBrowserSessionAutoAllow?: () => void;
}) {
  const [draft, setDraft] = createSignal<string>();
  const [browserAutoAllowChecked, setBrowserAutoAllowChecked] = createSignal(false);
  const [questionDrafts, setQuestionDrafts] = createSignal<AskQuestionDraft[]>(
    createAskQuestionDrafts(props.approval.questions ?? []),
  );
  let cardEl: HTMLElement | undefined;
  const [state, setState] = createSignal<"idle" | "submitting" | "submitted">("idle");
  const [error, setError] = createSignal("");
  const command = () => draft() ?? props.approval.commandLine ?? "";
  const questions = () => props.approval.questions ?? [];
  const hasAskQuestions = () => props.approval.variant === "askQuestion" && questions().length > 0;
  const showBrowserAutoAllowOption = () =>
    props.effectiveApprovalPolicy === "auto_safe" &&
    !props.browserSessionAutoAllow &&
    Boolean(props.onEnableBrowserSessionAutoAllow) &&
    supportsBrowserSessionAutoAllow(props.approval);
  const structured = () =>
    (props.approval.variant === "askQuestion" && !hasAskQuestions()) ||
    ["deploy", "elicitation"].includes(props.approval.variant);

  createEffect(() => {
    const list = questions();
    if (questionDrafts().length !== list.length) {
      setQuestionDrafts(createAskQuestionDrafts(list));
    }
  });

  const canAllow = () =>
    state() === "idle" &&
    !structured() &&
    !(props.approval.variant === "runCommand" && !command().trim()) &&
    (!hasAskQuestions() || canSubmitAskQuestions(questions(), questionDrafts()));

  function updateQuestionDraft(
    index: number,
    updater: (current: AskQuestionDraft) => AskQuestionDraft,
  ) {
    setQuestionDrafts((prev) =>
      prev.map((item, idx) => (idx === index ? updater(item) : item)),
    );
  }

  // Only take focus when nothing else has it, so typing in the composer can never approve a command.
  onMount(() => {
    const active = document.activeElement;
    if (!active || active === document.body) cardEl?.focus({ preventScroll: true });
  });

  function onKeyDown(event: KeyboardEvent) {
    if (event.isComposing || event.keyCode === 229) return;
    if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return;
    const target = event.target as HTMLElement | null;
    const inTextInput = target?.tagName === "INPUT" || target?.tagName === "TEXTAREA";
    if (event.key === "Escape") {
      if (inTextInput) {
        event.preventDefault();
        event.stopPropagation();
        target.blur();
        cardEl?.focus({ preventScroll: true });
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      void respond(false);
    } else if (event.key === "Enter" && !inTextInput && target?.tagName !== "BUTTON" && canAllow()) {
      event.preventDefault();
      event.stopPropagation();
      void respond(true);
    }
  }

  async function respond(confirm: boolean, scope: Scope = "PERMISSION_SCOPE_ONCE") {
    const { trajectoryId, stepIndex, variant, commandLine, pathUri, supportsScope } = props.approval;
    if (state() !== "idle") return;
    setState("submitting");
    setError("");
    try {
      await invoke("respond_approval", {
        host: props.host,
        project: props.project,
        cascadeId: props.cascadeId || null,
        response: {
          trajectoryId, stepIndex, variant, confirm,
          ...(variant === "runCommand" && commandLine && { proposedCommandLine: commandLine }),
          ...(variant === "runCommand" && confirm && { submittedCommandLine: command() }),
          ...(pathUri && { pathUri }),
          ...(supportsScope && confirm && { scope }),
          ...(variant === "elicitation" && { action: "decline" }),
          ...(hasAskQuestions() &&
            confirm && {
              responses: buildAskQuestionResponses(questions(), questionDrafts()),
            }),
        },
      });
      if (confirm && browserAutoAllowChecked() && showBrowserAutoAllowOption()) {
        props.onEnableBrowserSessionAutoAllow?.();
      }
      setState("submitted");
    } catch (err) {
      setError(`${t.approval.failed}：${String(err)}`);
      setState("idle");
    }
  }

  return (
    <section
      class="approval-card"
      ref={cardEl}
      tabindex={-1}
      aria-label={t.approval.title}
      aria-busy={state() === "submitting"}
      onKeyDown={onKeyDown}
    >
      <div class="approval-heading">
        <ShieldAlert size={ICON_SIZE.md} />
        <strong>{t.approval.titles[props.approval.title] ?? t.approval.title}</strong>
        <span class="approval-badge">{t.approval.pending}</span>
      </div>
      <Show when={props.approval.detail ?? props.approval.pathUri}>
        {(detail) => <div class="approval-detail">{detail()}</div>}
      </Show>
      <Show when={props.approval.mcpTool || props.approval.targetUrl}>
        <div class="approval-browser-meta">
          <Show when={props.approval.mcpTool}>
            {(tool) => (
              <div class="approval-browser-meta-row">
                <span class="approval-browser-meta-k">{zh.browserMcpToolLabel}</span>
                <code>
                  {props.approval.mcpServer ? `${props.approval.mcpServer} / ` : ""}
                  {tool()}
                </code>
              </div>
            )}
          </Show>
          <Show when={props.approval.targetUrl}>
            {(url) => (
              <div class="approval-browser-meta-row">
                <span class="approval-browser-meta-k">{zh.browserTargetUrlLabel}</span>
                <code>{url()}</code>
              </div>
            )}
          </Show>
        </div>
      </Show>
      <Show when={showBrowserAutoAllowOption()}>
        <label class="approval-browser-auto-allow">
          <input
            type="checkbox"
            checked={browserAutoAllowChecked()}
            disabled={state() !== "idle"}
            onChange={(e) => setBrowserAutoAllowChecked(e.currentTarget.checked)}
          />
          <span class="approval-browser-auto-allow-text">
            <strong>{zh.browserSessionAutoAllowLabel}</strong>
            <span>{zh.browserSessionAutoAllowHint}</span>
          </span>
        </label>
      </Show>
      <Show when={props.approval.variant === "runCommand"}>
        <label class="approval-field">
          <span>{t.approval.command}</span>
          <input
            value={command()}
            disabled={state() !== "idle"}
            spellcheck={false}
            onInput={(event) => setDraft(event.currentTarget.value)}
          />
        </label>
      </Show>
      <Show when={hasAskQuestions()}>
        <div class="approval-questions">
          <Index each={questions()}>
            {(question, idx) => {
              const currentDraft = () =>
                questionDrafts()[idx] ?? { selectedOptionIds: [], writeInResponse: "", skipped: false };
              const multi = () => Boolean(question().isMultiSelect);
              return (
                <div class="approval-question" classList={{ skipped: currentDraft().skipped }}>
                  <div class="approval-question-head">
                    <span class="approval-question-title">
                      <Show when={questions().length > 1}>
                        <span class="approval-question-index">{idx + 1}.</span>
                      </Show>
                      <span>{question().question}</span>
                      <Show when={multi()}>
                        <span class="approval-question-tag">{zh.multiSelectBadge}</span>
                      </Show>
                    </span>
                    <button
                      type="button"
                      class="approval-question-skip"
                      classList={{ active: currentDraft().skipped }}
                      disabled={state() !== "idle"}
                      onClick={() =>
                        updateQuestionDraft(idx, (cur) => toggleAskQuestionSkip(cur))
                      }
                    >
                      {currentDraft().skipped ? zh.skippedQuestion : zh.skipQuestion}
                    </button>
                  </div>
                  <Show when={question().options.length > 0}>
                    <div
                      class="approval-options"
                      role={multi() ? "group" : "radiogroup"}
                      aria-label={question().question}
                    >
                      <For each={question().options}>
                        {(option) => {
                          const selected = () =>
                            !currentDraft().skipped &&
                            currentDraft().selectedOptionIds.includes(option.id);
                          return (
                            <button
                              type="button"
                              class="approval-option"
                              classList={{ selected: selected(), multi: multi() }}
                              role={multi() ? "checkbox" : "radio"}
                              aria-checked={selected()}
                              disabled={state() !== "idle"}
                              onClick={() =>
                                updateQuestionDraft(idx, (cur) =>
                                  toggleAskQuestionOption(question(), cur, option.id),
                                )
                              }
                            >
                              <span class="approval-option-indicator" aria-hidden="true">
                                <Show when={selected()}>
                                  <Check size={ICON_SIZE.xs} />
                                </Show>
                              </span>
                              <span class="approval-option-text">{option.text}</span>
                            </button>
                          );
                        }}
                      </For>
                    </div>
                  </Show>
                  <input
                    type="text"
                    class="approval-question-writein"
                    value={currentDraft().writeInResponse}
                    placeholder={zh.writeInPlaceholder}
                    disabled={state() !== "idle"}
                    onInput={(event) => {
                      const val = event.currentTarget.value;
                      updateQuestionDraft(idx, (cur) =>
                        setAskQuestionWriteIn(question(), cur, val),
                      );
                    }}
                  />
                </div>
              );
            }}
          </Index>
        </div>
      </Show>
      <Show when={structured()}><p class="approval-note">{t.approval.needsDetails}</p></Show>
      <Show when={error()}><div class="notice error" role="alert">{error()}</div></Show>
      <div class="approval-actions">
        <span class="approval-status" role="status" aria-live="polite">
          {state() === "submitting" ? t.approval.submitting : state() === "submitted" ? t.approval.submitted : ""}
        </span>
        <button
          type="button"
          class="secondary"
          disabled={state() !== "idle"}
          onClick={() => void respond(false)}
        >
          {hasAskQuestions() ? zh.cancelQuestion : t.approval.deny}
          <kbd class="approval-kbd">Esc</kbd>
        </button>
        <Show when={props.approval.supportsScope}>
          <For each={widerScopes}>
            {(value) => (
              <button
                type="button"
                class="secondary"
                disabled={!canAllow()}
                title={zh.scopeTitles[value]}
                onClick={() => void respond(true, value)}
              >
                {zh.scopeButtons[value]}
              </button>
            )}
          </For>
        </Show>
        <button
          type="button"
          class="primary"
          disabled={!canAllow()}
          title={hasAskQuestions() ? zh.submitAnswersTitle : zh.allowOnceTitle}
          onClick={() => void respond(true)}
        >
          {hasAskQuestions()
            ? zh.submitAnswers
            : props.approval.supportsScope
              ? zh.allowOnce
              : t.approval.allow}
          <kbd class="approval-kbd">Enter</kbd>
        </button>
      </div>
    </section>
  );
}
