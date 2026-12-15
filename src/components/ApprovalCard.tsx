import { invoke } from "@tauri-apps/api/core";
import { ShieldAlert } from "lucide-solid";
import { Show, createSignal } from "solid-js";
import { t } from "../i18n";
import { CustomSelect } from "./CustomSelect";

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
const scopeOptions = scopes.map((value) => ({
  value,
  label: t.approval.scopes[value],
}));

export const approvalKey = (approval: PendingApproval) =>
  JSON.stringify([approval.trajectoryId, approval.stepIndex, approval.variant]);

export function ApprovalCard(props: {
  host: string;
  project: string;
  cascadeId?: string;
  approval: PendingApproval;
}) {
  const [draft, setDraft] = createSignal<string>();
  const [scope, setScope] = createSignal<Scope>("PERMISSION_SCOPE_ONCE");
  const [state, setState] = createSignal<"idle" | "submitting" | "submitted">("idle");
  const [error, setError] = createSignal("");
  const command = () => draft() ?? props.approval.commandLine ?? "";
  const structured = () => ["askQuestion", "deploy", "elicitation"].includes(props.approval.variant);

  async function respond(confirm: boolean) {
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
          ...(supportsScope && confirm && { scope: scope() }),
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
    <section class="approval-card" aria-label={t.approval.title} aria-busy={state() === "submitting"}>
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
      <Show when={props.approval.supportsScope}>
        <label class="approval-field">
          <span>{t.approval.scope}</span>
          <CustomSelect
            value={scope()}
            options={scopeOptions}
            disabled={state() !== "idle"}
            ariaLabel={t.approval.scope}
            onChange={(value) => setScope(value as Scope)}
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
        </button>
        <button
          type="button"
          class="primary"
          disabled={state() !== "idle" || structured() || (props.approval.variant === "runCommand" && !command().trim())}
          onClick={() => void respond(true)}
        >
          {t.approval.allow}
        </button>
      </div>
    </section>
  );
}
