import { mergeProps, splitProps, type JSX } from "solid-js";

export type ButtonVariant = "primary" | "secondary" | "ghost" | "danger";
export type ButtonSize = "sm" | "md" | "lg";

export type ButtonProps = JSX.ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: ButtonVariant;
  size?: ButtonSize;
  loading?: boolean;
  active?: boolean;
  block?: boolean;
};

export function Button(rawProps: ButtonProps): JSX.Element {
  const props = mergeProps(
    { variant: "secondary" as ButtonVariant, size: "md" as ButtonSize, type: "button" as const },
    rawProps,
  );
  const [local, rest] = splitProps(props, [
    "variant",
    "size",
    "loading",
    "active",
    "block",
    "class",
    "classList",
    "disabled",
    "children",
  ]);

  return (
    <button
      {...rest}
      disabled={Boolean(local.disabled || local.loading)}
      aria-busy={local.loading ? "true" : undefined}
      class={
        local.class
          ? `ag-btn ag-btn--${local.size} ag-btn--${local.variant} ${local.class}`
          : `ag-btn ag-btn--${local.size} ag-btn--${local.variant}`
      }
      classList={{
        "ag-btn--block": Boolean(local.block),
        "is-loading": Boolean(local.loading),
        "is-active": Boolean(local.active),
        ...local.classList,
      }}
    >
      {local.children}
    </button>
  );
}

export type IconButtonProps = JSX.ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: ButtonVariant;
  size?: ButtonSize;
  active?: boolean;
  /** Accessible label applied to `aria-label` (and `title` when `title` is not explicitly set). */
  label?: string;
};

export function IconButton(rawProps: IconButtonProps): JSX.Element {
  const props = mergeProps(
    { variant: "ghost" as ButtonVariant, size: "md" as ButtonSize, type: "button" as const },
    rawProps,
  );
  const [local, rest] = splitProps(props, [
    "variant",
    "size",
    "active",
    "label",
    "title",
    "aria-label",
    "class",
    "classList",
    "children",
  ]);

  return (
    <button
      {...rest}
      aria-label={local["aria-label"] ?? local.label}
      title={local.title ?? local.label}
      class={
        local.class
          ? `ag-icon-btn ag-icon-btn--${local.size} ag-icon-btn--${local.variant} ${local.class}`
          : `ag-icon-btn ag-icon-btn--${local.size} ag-icon-btn--${local.variant}`
      }
      classList={{
        "is-active": Boolean(local.active),
        ...local.classList,
      }}
    >
      {local.children}
    </button>
  );
}
