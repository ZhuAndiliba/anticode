import { Check, Copy } from "lucide-solid";
import { Show, createSignal, onCleanup, type JSX } from "solid-js";
import "./ThinkingDots.css";
import { thinkingDotsText as zh } from "../locales/zh-CN";

async function copyText(text: string): Promise<boolean> {
  try {
    if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fallback below
  }
  try {
    const area = document.createElement("textarea");
    area.value = text;
    area.setAttribute("readonly", "");
    area.style.position = "fixed";
    area.style.top = "-9999px";
    area.style.opacity = "0";
    document.body.appendChild(area);
    area.select();
    const ok = document.execCommand("copy");
    document.body.removeChild(area);
    return ok;
  } catch {
    return false;
  }
}

export function ThinkingDots(props: { label: string }): JSX.Element {
  return (
    <div class="thinking-dots" role="status" aria-live="polite">
      <span class="thinking-dots-group" aria-hidden="true">
        <span class="thinking-dot" />
        <span class="thinking-dot" />
        <span class="thinking-dot" />
      </span>
      <span class="thinking-dots-label">{props.label}</span>
    </div>
  );
}

export function MessageCopyButton(props: { text: string }): JSX.Element {
  const [copied, setCopied] = createSignal(false);
  let timer: ReturnType<typeof setTimeout> | undefined;

  onCleanup(() => {
    if (timer !== undefined) clearTimeout(timer);
  });

  async function handleCopy() {
    if (!props.text) return;
    const ok = await copyText(props.text);
    if (!ok) return;
    setCopied(true);
    if (timer !== undefined) clearTimeout(timer);
    timer = setTimeout(() => setCopied(false), 1800);
  }

  return (
    <button
      type="button"
      class="message-copy-btn"
      classList={{ copied: copied() }}
      disabled={!props.text}
      onClick={() => void handleCopy()}
      aria-label={copied() ? zh.messageCopyBtn : zh.messageCopyBtn2}
      title={copied() ? zh.messageCopyBtn3 : zh.messageCopyBtn4}
    >
      <Show when={copied()} fallback={<Copy size={13} />}>
        <Check size={13} />
      </Show>
      <Show when={copied()}>
        <span class="message-copy-feedback">{zh.messageCopyBtn3}</span>
      </Show>
    </button>
  );
}
