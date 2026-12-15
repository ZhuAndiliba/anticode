import { AlertTriangle, ShieldAlert, X } from "lucide-solid";
import { Show } from "solid-js";
import type { HostKeyPrompt, ParsedHostKeyError } from "../types";
import { hostKeyModalText as zh } from "../locales/zh-CN";

function isBackdropClick(e: MouseEvent & { currentTarget: HTMLDialogElement }): boolean {
  if (e.target !== e.currentTarget) return false;
  const rect = e.currentTarget.getBoundingClientRect();
  if (rect.width === 0 && rect.height === 0) return true;
  return (
    e.clientX < rect.left ||
    e.clientX > rect.right ||
    e.clientY < rect.top ||
    e.clientY > rect.bottom
  );
}

function extractJsonObject(raw: string): string | null {
  const start = raw.indexOf("{");
  if (start < 0) return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < raw.length; i++) {
    const ch = raw[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === "{") {
      depth++;
    } else if (ch === "}") {
      depth--;
      if (depth === 0) {
        return raw.slice(start, i + 1);
      }
    }
  }
  return null;
}

export function parseHostKeyError(err: unknown): ParsedHostKeyError | null {
  const text = typeof err === "string" ? err : err instanceof Error ? err.message : String(err ?? "");
  let kind: "unknown" | "changed" | null = null;
  let marker = "";
  if (text.includes("HOST_KEY_CHANGED:")) {
    kind = "changed";
    marker = "HOST_KEY_CHANGED:";
  } else if (text.includes("HOST_KEY_UNKNOWN:")) {
    kind = "unknown";
    marker = "HOST_KEY_UNKNOWN:";
  }
  if (!kind) return null;

  const after = text.slice(text.indexOf(marker) + marker.length).trim();
  const jsonText = extractJsonObject(after) ?? after;
  try {
    const parsed = JSON.parse(jsonText) as Partial<HostKeyPrompt>;
    if (
      typeof parsed?.hostname === "string" &&
      typeof parsed?.port === "number" &&
      typeof parsed?.algorithm === "string" &&
      typeof parsed?.fingerprint === "string" &&
      typeof parsed?.publicKey === "string"
    ) {
      return {
        kind,
        prompt: {
          hostname: parsed.hostname,
          port: parsed.port,
          algorithm: parsed.algorithm,
          fingerprint: parsed.fingerprint,
          publicKey: parsed.publicKey,
          previousFingerprint: parsed.previousFingerprint ?? null,
        },
      };
    }
  } catch {
    // Ignore malformed payload
  }
  return null;
}

export function HostKeyModal(props: {
  state: ParsedHostKeyError | null;
  busy?: boolean;
  error?: string;
  onConfirm: () => void | Promise<void>;
  onCancel: () => void;
}) {
  return (
    <Show when={props.state}>
      {(current) => {
        const isChanged = () => current().kind === "changed";
        const prompt = () => current().prompt;
        return (
          <dialog
            class="dialog host-key-dialog"
            classList={{ danger: isChanged() }}
            ref={(el) => queueMicrotask(() => { if (!el.open) el.showModal(); })}
            aria-labelledby="host-key-title"
            onClick={(e) => {
              if (!props.busy && isBackdropClick(e)) props.onCancel();
            }}
            onCancel={(event) => {
              event.preventDefault();
              if (!props.busy) props.onCancel();
            }}
          >
            <div class="dialog-top">
              <div class="emblem" classList={{ "emblem-danger": isChanged(), "emblem-warn": !isChanged() }}>
                <Show when={isChanged()} fallback={<ShieldAlert size={22} />}>
                  <AlertTriangle size={22} />
                </Show>
              </div>
              <button
                type="button"
                class="icon"
                title={zh.title}
                aria-label={zh.title}
                disabled={props.busy}
                onClick={props.onCancel}
              >
                <X size={18} />
              </button>
            </div>

            <h2 id="host-key-title">
              {isChanged() ? zh.h2 : zh.h22}
            </h2>
            <p class="host-key-desc">
              {isChanged()
                ? zh.hostKeyDesc
                : zh.hostKeyDesc2}
            </p>

            <div class="host-key-meta">
              <div class="host-key-row">
                <span>{zh.span}</span>
                <code>{prompt().hostname}:{prompt().port}</code>
              </div>
              <div class="host-key-row">
                <span>{zh.span2}</span>
                <code>{prompt().algorithm}</code>
              </div>
              <Show when={isChanged() && prompt().previousFingerprint}>
                <div class="host-key-row column">
                  <span>{zh.span3}</span>
                  <code class="fp-box fp-old">{prompt().previousFingerprint}</code>
                </div>
              </Show>
              <div class="host-key-row column">
                <span>{isChanged() ? zh.span4 : zh.span5}</span>
                <code class="fp-box" classList={{ "fp-new": isChanged() }}>{prompt().fingerprint}</code>
              </div>
            </div>

            <Show when={props.error}>
              <div class="notice error" role="alert">{props.error}</div>
            </Show>

            <div class="dialog-buttons">
              <button type="button" class="secondary" disabled={props.busy} onClick={props.onCancel}>
                {zh.secondary}
              </button>
              <button
                type="button"
                class={isChanged() ? "primary danger-btn" : "primary"}
                disabled={props.busy}
                onClick={() => void props.onConfirm()}
              >
                {props.busy
                  ? zh.button
                  : isChanged()
                    ? zh.button2
                    : zh.button3}
              </button>
            </div>
          </dialog>
        );
      }}
    </Show>
  );
}
