import { mergeProps, Show, splitProps, type JSX } from "solid-js";

export type CardVariant = "default" | "subtle" | "elevated";

export type CardProps = JSX.HTMLAttributes<HTMLDivElement> & {
  variant?: CardVariant;
  interactive?: boolean;
};

export function Card(rawProps: CardProps): JSX.Element {
  const props = mergeProps({ variant: "default" as CardVariant }, rawProps);
  const [local, rest] = splitProps(props, [
    "variant",
    "interactive",
    "class",
    "classList",
    "children",
  ]);

  return (
    <div
      {...rest}
      class={local.class ? `ag-card ${local.class}` : "ag-card"}
      classList={{
        "ag-card--subtle": local.variant === "subtle",
        "ag-card--elevated": local.variant === "elevated",
        "ag-card--interactive": Boolean(local.interactive),
        ...local.classList,
      }}
    >
      {local.children}
    </div>
  );
}

export type SectionProps = JSX.HTMLAttributes<HTMLElement> & {
  title?: JSX.Element;
  description?: JSX.Element;
  actions?: JSX.Element;
};

export function Section(rawProps: SectionProps): JSX.Element {
  const [local, rest] = splitProps(rawProps, [
    "title",
    "description",
    "actions",
    "class",
    "classList",
    "children",
  ]);

  return (
    <section
      {...rest}
      class={local.class ? `ag-section ${local.class}` : "ag-section"}
      classList={local.classList}
    >
      <Show when={local.title || local.description || local.actions}>
        <div class="ag-section-header">
          <div class="ag-section-heading">
            <Show when={local.title}>
              <h3 class="ag-section-title">{local.title}</h3>
            </Show>
            <Show when={local.description}>
              <p class="ag-section-desc">{local.description}</p>
            </Show>
          </div>
          <Show when={local.actions}>
            <div class="ag-section-actions">{local.actions}</div>
          </Show>
        </div>
      </Show>
      {local.children}
    </section>
  );
}

export type PanelHeaderProps = JSX.HTMLAttributes<HTMLDivElement> & {
  title?: JSX.Element;
  actions?: JSX.Element;
  compact?: boolean;
};

export function PanelHeader(rawProps: PanelHeaderProps): JSX.Element {
  const [local, rest] = splitProps(rawProps, [
    "title",
    "actions",
    "compact",
    "class",
    "classList",
    "children",
  ]);

  return (
    <div
      {...rest}
      class={local.class ? `ag-panel-header ${local.class}` : "ag-panel-header"}
      classList={{
        "ag-panel-header--compact": Boolean(local.compact),
        ...local.classList,
      }}
    >
      <Show when={local.title}>
        <div class="ag-panel-header-title">{local.title}</div>
      </Show>
      {local.children}
      <Show when={local.actions}>
        <div class="ag-panel-header-actions">{local.actions}</div>
      </Show>
    </div>
  );
}

export type EmptyStateProps = JSX.HTMLAttributes<HTMLDivElement> & {
  icon?: JSX.Element;
  title: JSX.Element;
  description?: JSX.Element;
  actions?: JSX.Element;
};

export function EmptyState(rawProps: EmptyStateProps): JSX.Element {
  const [local, rest] = splitProps(rawProps, [
    "icon",
    "title",
    "description",
    "actions",
    "class",
    "classList",
    "children",
  ]);

  return (
    <div
      {...rest}
      class={local.class ? `ag-empty-state ${local.class}` : "ag-empty-state"}
      classList={local.classList}
    >
      <Show when={local.icon}>
        <div class="ag-empty-state-icon" aria-hidden="true">
          {local.icon}
        </div>
      </Show>
      <h4 class="ag-empty-state-title">{local.title}</h4>
      <Show when={local.description}>
        <p class="ag-empty-state-desc">{local.description}</p>
      </Show>
      {local.children}
      <Show when={local.actions}>
        <div class="ag-empty-state-actions">{local.actions}</div>
      </Show>
    </div>
  );
}
