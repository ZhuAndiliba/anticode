import { Check, Copy } from "lucide-solid";
import { Show, createSignal, onCleanup, type JSX } from "solid-js";
import "./ThinkingDots.css";
import { commonText, thinkingDotsText as zh } from "../locales/zh-CN";
import { copyText } from "../lib/clipboard";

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
      title={copied() ? commonText.copied : commonText.copy}
    >
      <Show when={copied()} fallback={<Copy size={13} />}>
        <Check size={13} />
      </Show>
      <Show when={copied()}>
        <span class="message-copy-feedback">{commonText.copied}</span>
      </Show>
    </button>
  );
}
