import { invoke } from "@tauri-apps/api/core";
import { ShieldAlert } from "lucide-solid";
import { For, Show, createSignal, onMount } from "solid-js";
import { t } from "../i18n";
import { approvalCardText as zh } from "../locales/zh-CN";

export type PendingApproval = {
  trajectoryId: string;
  stepIndex: number;
  variant: string;
  title: string;
  detail: string | null;
  commandLine: string | null;
  pathUri: string | null;
  supportsScope: boolean;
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
}) {
  const [draft, setDraft] = createSignal<string>();
  let cardEl: HTMLElement | undefined;
  const [state, setState] = createSignal<"idle" | "submitting" | "submitted">("idle");
  const [error, setError] = createSignal("");
  const command = () => draft() ?? props.approval.commandLine ?? "";
  const structured = () => ["askQuestion", "deploy", "elicitation"].includes(props.approval.variant);

  const canAllow = () =>
    state() === "idle" &&
    !structured() &&
    !(props.approval.variant === "runCommand" && !command().trim());

  // Only take focus when nothing else has it, so typing in the composer can never approve a command.
  onMount(() => {
    const active = document.activeElement;
    if (!active || active === document.body) cardEl?.focus({ preventScroll: true });
  });

  function onKeyDown(event: KeyboardEvent) {
    if (event.isComposing || event.keyCode === 229) return;
    if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return;
    const target = event.target as HTMLElement | null;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      void respond(false);
    } else if (event.key === "Enter" && target?.tagName !== "BUTTON" && canAllow()) {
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
        },
      });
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
        <ShieldAlert size={17} />
        <strong>{t.approval.titles[props.approval.title] ?? t.approval.title}</strong>
        <span class="approval-badge">{t.approval.pending}</span>
      </div>
      <Show when={props.approval.detail ?? props.approval.pathUri}>
        {(detail) => <div class="approval-detail">{detail()}</div>}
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
          {t.approval.deny}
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
          title={zh.allowOnceTitle}
          onClick={() => void respond(true)}
        >
          {props.approval.supportsScope ? zh.allowOnce : t.approval.allow}
          <kbd class="approval-kbd">Enter</kbd>
        </button>
      </div>
    </section>
  );
}
