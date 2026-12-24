import { mergeProps, Show, splitProps, type JSX } from "solid-js";

export type InputSize = "sm" | "md" | "lg";

export type InputProps = Omit<JSX.InputHTMLAttributes<HTMLInputElement>, "size"> & {
  size?: InputSize;
  invalid?: boolean;
  /** Native HTML `size` attribute when needed. */
  htmlSize?: number;
};

export function Input(rawProps: InputProps): JSX.Element {
  const props = mergeProps({ size: "md" as InputSize }, rawProps);
  const [local, rest] = splitProps(props, [
    "size",
    "invalid",
    "htmlSize",
    "class",
    "classList",
    "aria-invalid",
  ]);

  return (
    <input
      {...rest}
      size={local.htmlSize}
      aria-invalid={local["aria-invalid"] ?? (local.invalid ? "true" : undefined)}
      class={
        local.class
          ? `ag-input ag-input--${local.size} ${local.class}`
          : `ag-input ag-input--${local.size}`
      }
      classList={{
        "is-invalid": Boolean(local.invalid),
        ...local.classList,
      }}
    />
  );
}

export type TextAreaProps = JSX.TextareaHTMLAttributes<HTMLTextAreaElement> & {
  invalid?: boolean;
};

export function TextArea(rawProps: TextAreaProps): JSX.Element {
  const [local, rest] = splitProps(rawProps, [
    "invalid",
    "class",
    "classList",
    "aria-invalid",
  ]);

  return (
    <textarea
      {...rest}
      aria-invalid={local["aria-invalid"] ?? (local.invalid ? "true" : undefined)}
      class={local.class ? `ag-textarea ${local.class}` : "ag-textarea"}
      classList={{
        "is-invalid": Boolean(local.invalid),
        ...local.classList,
      }}
    />
  );
}

export type FieldProps = JSX.HTMLAttributes<HTMLDivElement> & {
  label?: JSX.Element;
  hint?: JSX.Element;
  error?: JSX.Element;
  htmlFor?: string;
};

export function Field(rawProps: FieldProps): JSX.Element {
  const [local, rest] = splitProps(rawProps, [
    "label",
    "hint",
    "error",
    "htmlFor",
    "class",
    "classList",
    "children",
  ]);

  return (
    <div
      {...rest}
      class={local.class ? `ag-field ${local.class}` : "ag-field"}
      classList={local.classList}
    >
      <Show when={local.label}>
        <label class="ag-field-label" for={local.htmlFor}>
          {local.label}
        </label>
      </Show>
      {local.children}
      <Show when={local.error} fallback={
        <Show when={local.hint}>
          <div class="ag-field-hint">{local.hint}</div>
        </Show>
      }>
        <div class="ag-field-error" role="alert">{local.error}</div>
      </Show>
    </div>
  );
}
