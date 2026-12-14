import { invoke } from "@tauri-apps/api/core";
import { ShieldAlert } from "lucide-solid";
import { For, Show, createSignal } from "solid-js";
import { t } from "../i18n";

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

export const approvalKey = (approval: PendingApproval) =>
  JSON.stringify([approval.trajectoryId, approval.stepIndex, approval.variant]);

export function ApprovalCard(props: { host: string; project: string; approval: PendingApproval }) {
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
        <span>{t.approval.pending}</span>
      </div>
      <Show when={props.approval.detail ?? props.approval.pathUri}>
        {(detail) => <div class="approval-detail">{detail()}</div>}
      </Show>
      <Show when={props.approval.variant === "runCommand"}>
        <label>{t.approval.command}
          <input value={command()} disabled={state() !== "idle"} spellcheck={false}
            onInput={(event) => setDraft(event.currentTarget.value)} />
        </label>
      </Show>
      <Show when={props.approval.supportsScope}>
        <label>{t.approval.scope}
          <select value={scope()} disabled={state() !== "idle"}
            onChange={(event) => setScope(event.currentTarget.value as Scope)}>
            <For each={scopes}>{(value) => <option value={value}>{t.approval.scopes[value]}</option>}</For>
          </select>
        </label>
      </Show>
      <Show when={structured()}><p>{t.approval.needsDetails}</p></Show>
      <Show when={error()}><div class="notice" role="alert">{error()}</div></Show>
      <div class="approval-actions">
        <span role="status">
          {state() === "submitting" ? t.approval.submitting : state() === "submitted" ? t.approval.submitted : ""}
        </span>
        <button type="button" class="secondary" disabled={state() !== "idle"} onClick={() => void respond(false)}>{t.approval.deny}</button>
        <button type="button" class="primary"
          disabled={state() !== "idle" || structured() || (props.approval.variant === "runCommand" && !command().trim())}
          onClick={() => void respond(true)}>{t.approval.allow}</button>
      </div>
    </section>
  );
}
