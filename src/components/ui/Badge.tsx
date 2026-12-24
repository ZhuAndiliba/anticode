import { mergeProps, splitProps, type JSX } from "solid-js";

export type BadgeTone = "muted" | "accent" | "success" | "warn" | "danger";

export type BadgeProps = JSX.HTMLAttributes<HTMLSpanElement> & {
  tone?: BadgeTone;
};

export function Badge(rawProps: BadgeProps): JSX.Element {
  const props = mergeProps({ tone: "muted" as BadgeTone }, rawProps);
  const [local, rest] = splitProps(props, ["tone", "class", "classList", "children"]);

  return (
    <span
      {...rest}
      class={
        local.class
          ? `ag-badge ag-badge--${local.tone} ${local.class}`
          : `ag-badge ag-badge--${local.tone}`
      }
      classList={local.classList}
    >
      {local.children}
    </span>
  );
}

export type PillProps = JSX.HTMLAttributes<HTMLSpanElement> & {
  tone?: BadgeTone;
};

export function Pill(rawProps: PillProps): JSX.Element {
  const props = mergeProps({ tone: "muted" as BadgeTone }, rawProps);
  const [local, rest] = splitProps(props, ["tone", "class", "classList", "children"]);

  return (
    <span
      {...rest}
      class={
        local.class
          ? `ag-pill ag-pill--${local.tone} ${local.class}`
          : `ag-pill ag-pill--${local.tone}`
      }
      classList={local.classList}
    >
      {local.children}
    </span>
  );
}
