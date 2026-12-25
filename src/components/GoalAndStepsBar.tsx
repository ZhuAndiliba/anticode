import {
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Circle,
  ListChecks,
  Loader2,
  MinusCircle,
  Pencil,
  ShieldAlert,
  Target,
  X,
  XCircle,
} from "lucide-solid";
import { For, Match, Show, Switch, createMemo, createSignal, type JSX } from "solid-js";
import "./GoalAndStepsBar.css";
import { commonText, goalAndStepsBarText as zh } from "../locales/zh-CN";

export type PlanStepStatus =
  | "done"
  | "in_progress"
  | "pending"
  | "failed"
  | "skipped"
  | string;

export type PlanStepItem = {
  title: string;
  status: PlanStepStatus;
};

export type GoalState = {
  text: string;
  completed?: boolean;
  updatedAt?: number;
};

export type GoalAndStepsBarProps = {
  goal?: GoalState | string | null;
  goalCompleted?: boolean;
  onUpdateGoal?: (text: string) => void;
  onToggleGoalCompleted?: (completed: boolean) => void;
  onClearGoal?: () => void;
  steps?: readonly PlanStepItem[];
  /** The agent is blocked on a tool approval; show that instead of a running spinner. */
  awaitingApproval?: boolean;
  defaultStepsExpanded?: boolean;
  sticky?: boolean;
  class?: string;
};

function normalizeStatus(raw: string): "done" | "in_progress" | "failed" | "skipped" | "pending" {
  const s = raw.trim().toLowerCase();
  if (s === "done" || s === "completed" || s === "success") return "done";
  if (s === "in_progress" || s === "running" || s === "active") return "in_progress";
  if (s === "failed" || s === "error") return "failed";
  if (s === "skipped" || s === "cancelled") return "skipped";
  return "pending";
}

function statusLabel(status: "done" | "in_progress" | "failed" | "skipped" | "pending"): string {
  switch (status) {
    case "done":
      return commonText.completed;
    case "in_progress":
      return zh.statusLabel2;
    case "failed":
      return zh.statusLabel3;
    case "skipped":
      return zh.statusLabel4;
    case "pending":
      return zh.statusLabel5;
  }
}

export function GoalAndStepsBar(props: GoalAndStepsBarProps): JSX.Element {
  const [editingGoal, setEditingGoal] = createSignal(false);
  const [goalDraft, setGoalDraft] = createSignal("");
  const [stepsExpanded, setStepsExpanded] = createSignal(Boolean(props.defaultStepsExpanded));

  const goalText = createMemo(() => {
    const raw = props.goal;
    if (!raw) return "";
    return typeof raw === "string" ? raw.trim() : raw.text.trim();
  });

  const isGoalCompleted = createMemo(() => {
    if (props.goalCompleted !== undefined) return props.goalCompleted;
    const raw = props.goal;
    if (raw && typeof raw !== "string") return Boolean(raw.completed);
    return false;
  });

  const steps = createMemo<readonly PlanStepItem[]>(() => props.steps ?? []);

  const stepStats = createMemo(() => {
    const list = steps();
    let done = 0;
    let failed = 0;
    let activeStep: PlanStepItem | null = null;
    for (const item of list) {
      const st = normalizeStatus(item.status);
      if (st === "done") done += 1;
      else if (st === "failed") failed += 1;
      else if (st === "in_progress" && !activeStep) activeStep = item;
    }
    const total = list.length;
    const pct = total > 0 ? Math.round((done / total) * 100) : 0;
    return { done, failed, total, pct, activeStep };
  });

  const hasContent = createMemo(() => Boolean(goalText()) || steps().length > 0);

  function startEditGoal() {
    if (!props.onUpdateGoal) return;
    setGoalDraft(goalText());
    setEditingGoal(true);
  }

  function cancelEditGoal() {
    setEditingGoal(false);
    setGoalDraft("");
  }

  function saveGoal() {
    const next = goalDraft().trim();
    setEditingGoal(false);
    if (!next) {
      props.onClearGoal?.();
      return;
    }
    props.onUpdateGoal?.(next);
  }

  return (
    <Show when={hasContent()}>
      <div
        class={props.class ? `goal-steps-bar ${props.class}` : "goal-steps-bar"}
        classList={{ "is-sticky": props.sticky !== false }}
      >
        {/* Pinned /goal banner */}
        <Show when={goalText()}>
          <div
            class="goal-banner"
            classList={{ "is-completed": isGoalCompleted(), "is-editing": editingGoal() }}
          >
            <button
              type="button"
              class="goal-check-btn"
              classList={{ "is-checked": isGoalCompleted() }}
              aria-pressed={isGoalCompleted()}
              aria-label={isGoalCompleted() ? zh.goalCheckBtn : zh.goalCheckBtn2}
              title={isGoalCompleted() ? zh.goalCheckBtn3 : zh.goalCheckBtn2}
              disabled={!props.onToggleGoalCompleted}
              onClick={() => props.onToggleGoalCompleted?.(!isGoalCompleted())}
            >
              <Show when={isGoalCompleted()}>
                <Check size={11} strokeWidth={2.75} />
              </Show>
            </button>

            <span class="goal-tag">
              <Target size={11} />
              <span>{zh.span}</span>
            </span>

            <Show
              when={!editingGoal()}
              fallback={
                <div class="goal-edit-row">
                  <input
                    type="text"
                    class="goal-edit-input"
                    value={goalDraft()}
                    aria-label={zh.ariaLabel}
                    onInput={(e) => setGoalDraft(e.currentTarget.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") {
                        e.preventDefault();
                        saveGoal();
                      } else if (e.key === "Escape") {
                        e.preventDefault();
                        cancelEditGoal();
                      }
                    }}
                    autofocus
                  />
                  <button
                    type="button"
                    class="goal-icon-btn is-confirm"
                    title={zh.title}
                    aria-label={zh.title}
                    onClick={saveGoal}
                  >
                    <Check size={13} />
                  </button>
                  <button
                    type="button"
                    class="goal-icon-btn"
                    title={zh.title2}
                    aria-label={zh.title2}
                    onClick={cancelEditGoal}
                  >
                    <X size={13} />
                  </button>
                </div>
              }
            >
              <span
                class="goal-text"
                title={props.onUpdateGoal ? zh.goalText : goalText()}
                onDblClick={startEditGoal}
              >
                {goalText()}
              </span>

              <div class="goal-actions">
                <Show when={props.onUpdateGoal}>
                  <button
                    type="button"
                    class="goal-icon-btn"
                    title={zh.title3}
                    aria-label={zh.title3}
                    onClick={startEditGoal}
                  >
                    <Pencil size={12} />
                  </button>
                </Show>
                <Show when={props.onClearGoal}>
                  <button
                    type="button"
                    class="goal-icon-btn is-danger"
                    title={zh.title4}
                    aria-label={zh.title4}
                    onClick={() => props.onClearGoal?.()}
                  >
                    <X size={13} />
                  </button>
                </Show>
              </div>
            </Show>
          </div>
        </Show>

        {/* Live update_steps checklist strip */}
        <Show when={steps().length > 0}>
          <div class="steps-strip" classList={{ "is-expanded": stepsExpanded(), "is-awaiting-approval": Boolean(props.awaitingApproval) }}>
            <button
              type="button"
              class="steps-strip-header"
              aria-expanded={stepsExpanded()}
              onClick={() => setStepsExpanded((prev) => !prev)}
            >
              <span class="steps-strip-lead">
                <Switch fallback={<ListChecks size={13} class="steps-icon-neutral" />}>
                  <Match when={props.awaitingApproval}>
                    <ShieldAlert size={13} class="steps-icon-warn" />
                  </Match>
                  <Match when={stepStats().activeStep}>
                    <Loader2 size={13} class="steps-icon-spin" />
                  </Match>
                  <Match when={stepStats().failed > 0}>
                    <XCircle size={13} class="steps-icon-danger" />
                  </Match>
                  <Match when={stepStats().done === stepStats().total && stepStats().total > 0}>
                    <CheckCircle2 size={13} class="steps-icon-done" />
                  </Match>
                </Switch>

                <span class="steps-strip-summary">
                  <Show
                    when={stepStats().activeStep}
                    fallback={
                      stepStats().done === stepStats().total
                        ? zh.stepsStripSummary
                        : zh.stepsStripSummary2
                    }
                  >
                    {(active) =>
                      props.awaitingApproval ? zh.awaitingApprovalStep(active().title) : active().title
                    }
                  </Show>
                </span>
              </span>

              <span class="steps-strip-right">
                <span class="steps-progress-track" aria-hidden="true">
                  <span
                    class="steps-progress-fill"
                    classList={{
                      "is-complete": stepStats().done === stepStats().total && stepStats().failed === 0,
                      "has-failed": stepStats().failed > 0,
                      "is-awaiting-approval": Boolean(props.awaitingApproval) && stepStats().failed === 0 && stepStats().done < stepStats().total,
                    }}
                    style={{ width: `${stepStats().pct}%` }}
                  />
                </span>
                <span class="steps-count-badge">
                  {stepStats().done}/{stepStats().total}{zh.stepsCountBadge}
                </span>
                <span class="steps-chevron" aria-hidden="true">
                  <Show when={stepsExpanded()} fallback={<ChevronDown size={13} />}>
                    <ChevronUp size={13} />
                  </Show>
                </span>
              </span>
            </button>

            <Show when={stepsExpanded()}>
              <ol class="steps-list">
                <For each={steps()}>
                  {(step) => {
                    const st = () => normalizeStatus(step.status);
                    const isAwaiting = () => st() === "in_progress" && Boolean(props.awaitingApproval);
                    return (
                      <li
                        class={`steps-item is-${st()}`}
                        classList={{ "is-awaiting-approval": isAwaiting() }}
                      >
                        <span class="steps-item-icon" aria-hidden="true">
                          <Switch fallback={<Circle size={13} />}>
                            <Match when={st() === "done"}>
                              <CheckCircle2 size={13} />
                            </Match>
                            <Match when={isAwaiting()}>
                              <ShieldAlert size={13} class="steps-icon-warn" />
                            </Match>
                            <Match when={st() === "in_progress"}>
                              <Loader2 size={13} class="steps-icon-spin" />
                            </Match>
                            <Match when={st() === "failed"}>
                              <XCircle size={13} />
                            </Match>
                            <Match when={st() === "skipped"}>
                              <MinusCircle size={13} />
                            </Match>
                          </Switch>
                        </span>
                        <span class="steps-item-title">{step.title}</span>
                        <span
                          class={`steps-item-status is-${st()}`}
                          classList={{ "is-awaiting-approval": isAwaiting() }}
                        >
                          {isAwaiting() ? zh.awaitingApproval : statusLabel(st())}
                        </span>
                      </li>
                    );
                  }}
                </For>
              </ol>
            </Show>
          </div>
        </Show>
      </div>
    </Show>
  );
}
