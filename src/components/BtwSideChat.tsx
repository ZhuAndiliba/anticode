import {
  ArrowUp,
  ChevronDown,
  ChevronUp,
  CornerDownRight,
  CornerUpLeft,
  Loader2,
  Square,
  Trash2,
  X,
} from "lucide-solid";
import { For, Show, createMemo, createSignal, onMount, type JSX } from "solid-js";
import type { LightboxItem } from "./LightboxModal";
import { MarkdownMessage, type FileLinkInfo } from "./MarkdownMessage";
import "./BtwSideChat.css";
import { commonText, btwSideChatText as zh } from "../locales/zh-CN";

export type BtwTurn = {
  id: string;
  question: string;
  answer: string;
  streaming?: boolean;
  error?: string;
  createdAt?: number;
};

export type BtwSideThread = {
  id: string;
  title?: string;
  quotedContext?: string;
  turns: readonly BtwTurn[];
  createdAt?: number;
};

export type BtwSideChatProps = {
  host?: string;
  threads?: readonly BtwSideThread[];
  turns?: readonly BtwTurn[];
  title?: string;
  pending?: boolean;
  defaultCollapsed?: boolean;
  onAsk?: (question: string, threadId?: string) => void;
  onStop?: (threadId?: string) => void;
  onSendSummaryToMain?: (summaryMarkdown: string, threadId?: string) => void;
  onDeleteThread?: (threadId?: string) => void;
  onDeleteTurn?: (turnId: string, threadId?: string) => void;
  onOpenFile?: (path: string) => void;
  onOpenFileAtLine?: (info: FileLinkInfo) => void;
  onFileLinkContextMenu?: (info: FileLinkInfo, event: MouseEvent) => void;
  onOpenCustomization?: (pluginId: string) => void;
  onOpenLightbox?: (item: LightboxItem) => void;
  placeholder?: string;
  class?: string;
};

export function formatBtwSummaryMarkdown(
  turns: readonly BtwTurn[],
  title?: string,
): string {
  const heading = title?.trim()
    ? zh.heading(title.trim())
    : zh.heading2;
  const sections = turns.map((turn, idx) => {
    const q = turn.question.trim();
    const a = turn.answer.trim() || (turn.error ? zh.a(turn.error) : zh.a2);
    return zh.sections(idx + 1, q, a);
  });
  return [heading, "", ...sections].join("\n");
}

function BtwThreadCard(props: {
  host?: string;
  thread: BtwSideThread;
  pending?: boolean;
  defaultCollapsed?: boolean;
  onAsk?: (question: string, threadId?: string) => void;
  onStop?: (threadId?: string) => void;
  onSendSummaryToMain?: (summaryMarkdown: string, threadId?: string) => void;
  onDeleteThread?: (threadId?: string) => void;
  onDeleteTurn?: (turnId: string, threadId?: string) => void;
  onOpenFile?: (path: string) => void;
  onOpenFileAtLine?: (info: FileLinkInfo) => void;
  onFileLinkContextMenu?: (info: FileLinkInfo, event: MouseEvent) => void;
  onOpenCustomization?: (pluginId: string) => void;
  onOpenLightbox?: (item: LightboxItem) => void;
  placeholder?: string;
}): JSX.Element {
  const [collapsed, setCollapsed] = createSignal(Boolean(props.defaultCollapsed));
  const [draft, setDraft] = createSignal("");
  let inputRef: HTMLTextAreaElement | undefined;

  onMount(() => {
    if (props.thread.turns.length === 0 && !collapsed()) {
      queueMicrotask(() => inputRef?.focus());
    }
  });

  const isStreaming = createMemo(
    () => Boolean(props.pending) || props.thread.turns.some((t) => Boolean(t.streaming)),
  );

  const cardTitle = createMemo(() => {
    if (props.thread.title?.trim()) return props.thread.title.trim();
    const firstQ = props.thread.turns[0]?.question?.trim();
    if (firstQ) return firstQ;
    return zh.cardTitle;
  });

  function submitQuestion() {
    const q = draft().trim();
    if (!q || isStreaming()) return;
    setDraft("");
    setCollapsed(false);
    props.onAsk?.(q, props.thread.id);
  }

  function handleSendSummary() {
    if (props.thread.turns.length === 0 || isStreaming()) return;
    const md = formatBtwSummaryMarkdown(props.thread.turns, props.thread.title);
    props.onSendSummaryToMain?.(md, props.thread.id);
  }

  return (
    <section
      class="btw-card"
      classList={{ "is-collapsed": collapsed(), "is-streaming": isStreaming() }}
      aria-label={zh.ariaLabel(cardTitle())}
    >
      <header class="btw-card-header">
        <button
          type="button"
          class="btw-header-toggle"
          aria-expanded={!collapsed()}
          onClick={() => setCollapsed((prev) => !prev)}
        >
          <span class="btw-badge">
            <CornerDownRight size={11} />
            <span>/btw</span>
          </span>
          <span class="btw-title" title={cardTitle()}>
            {cardTitle()}
          </span>
          <span class="btw-turn-count">{props.thread.turns.length}{zh.btwTurnCount}</span>
          <Show when={isStreaming()}>
            <Loader2 size={12} class="btw-spin" />
          </Show>
        </button>

        <div class="btw-header-actions">
          <Show when={props.onSendSummaryToMain}>
            <button
              type="button"
              class="btw-summary-btn"
              disabled={props.thread.turns.length === 0 || isStreaming()}
              title={zh.title}
              aria-label={zh.title}
              onClick={handleSendSummary}
            >
              <CornerUpLeft size={12} />
              <span>{zh.span}</span>
            </button>
          </Show>

          <button
            type="button"
            class="btw-icon-btn"
            aria-label={collapsed() ? zh.btwIconBtn : zh.btwIconBtn2}
            title={collapsed() ? commonText.expand : commonText.collapse}
            onClick={() => setCollapsed((prev) => !prev)}
          >
            <Show when={collapsed()} fallback={<ChevronUp size={13} />}>
              <ChevronDown size={13} />
            </Show>
          </button>

          <Show when={props.onDeleteThread}>
            <button
              type="button"
              class="btw-icon-btn is-danger"
              aria-label={zh.ariaLabel2}
              title={zh.ariaLabel2}
              onClick={() => props.onDeleteThread?.(props.thread.id)}
            >
              <Trash2 size={12} />
            </button>
          </Show>
        </div>
      </header>

      <Show when={!collapsed()}>
        <div class="btw-card-body">
          <Show when={props.thread.quotedContext?.trim()}>
            {(quoted) => (
              <div class="btw-quoted-context">
                <span class="btw-quoted-label">{zh.btwQuotedLabel}</span>
                <div class="btw-quoted-text">{quoted()}</div>
              </div>
            )}
          </Show>
          <Show
            when={props.thread.turns.length > 0}
            fallback={
              <div class="btw-empty">
                {zh.btwEmpty}
              </div>
            }
          >
            <div class="btw-turns">
              <For each={props.thread.turns}>
                {(turn) => (
                  <div class="btw-turn">
                    <div class="btw-question-row">
                      <span class="btw-role-pill is-user">{zh.btwRolePill}</span>
                      <div class="btw-question-text">{turn.question}</div>
                      <Show when={props.onDeleteTurn}>
                        <button
                          type="button"
                          class="btw-turn-delete"
                          aria-label={zh.ariaLabel3}
                          title={zh.title2}
                          onClick={() => props.onDeleteTurn?.(turn.id, props.thread.id)}
                        >
                          <X size={11} />
                        </button>
                      </Show>
                    </div>

                    <div class="btw-answer-row">
                      <span class="btw-role-pill is-assistant">{zh.btwRolePill2}</span>
                      <div class="btw-answer-content">
                        <Show when={turn.error}>
                          <div class="btw-turn-error">{turn.error}</div>
                        </Show>
                        <Show
                          when={turn.answer || turn.streaming}
                          fallback={
                            <Show when={!turn.error}>
                              <span class="btw-waiting">{zh.btwWaiting}</span>
                            </Show>
                          }
                        >
                          <MarkdownMessage
                            host={props.host}
                            text={turn.answer}
                            streaming={turn.streaming}
                            onOpenFile={props.onOpenFile}
                            onOpenFileAtLine={props.onOpenFileAtLine}
                            onFileLinkContextMenu={props.onFileLinkContextMenu}
                            onOpenCustomization={props.onOpenCustomization}
                            onOpenLightbox={props.onOpenLightbox}
                          />
                        </Show>
                      </div>
                    </div>
                  </div>
                )}
              </For>
            </div>
          </Show>

          <Show when={props.onAsk}>
            <form
              class="btw-composer"
              onSubmit={(e) => {
                e.preventDefault();
                submitQuestion();
              }}
            >
              <textarea
                ref={(el) => {
                  inputRef = el;
                }}
                class="btw-input"
                rows={1}
                placeholder={props.placeholder ?? zh.btwInput}
                value={draft()}
                disabled={isStreaming()}
                onInput={(e) => setDraft(e.currentTarget.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.shiftKey && !e.isComposing && e.keyCode !== 229) {
                    e.preventDefault();
                    submitQuestion();
                  }
                }}
              />
              <Show
                when={isStreaming() && props.onStop}
                fallback={
                  <button
                    type="submit"
                    class="btw-send-btn"
                    disabled={!draft().trim() || isStreaming()}
                    aria-label={zh.ariaLabel4}
                    title={zh.ariaLabel4}
                  >
                    <ArrowUp size={13} />
                  </button>
                }
              >
                <button
                  type="button"
                  class="btw-stop-btn"
                  aria-label={zh.ariaLabel5}
                  title={zh.ariaLabel5}
                  onClick={() => props.onStop?.(props.thread.id)}
                >
                  <Square size={10} fill="currentColor" />
                </button>
              </Show>
            </form>
          </Show>
        </div>
      </Show>
    </section>
  );
}

export function BtwSideChat(props: BtwSideChatProps): JSX.Element {
  const normalizedThreads = createMemo<readonly BtwSideThread[]>(() => {
    if (props.threads && props.threads.length > 0) {
      return props.threads;
    }
    if (props.turns !== undefined) {
      return [
        {
          id: "btw-default",
          title: props.title,
          turns: props.turns,
        },
      ];
    }
    return [];
  });

  return (
    <Show when={normalizedThreads().length > 0}>
      <div class={props.class ? `btw-subtree-stack ${props.class}` : "btw-subtree-stack"}>
        <For each={normalizedThreads()}>
          {(thread) => (
            <BtwThreadCard
              host={props.host}
              thread={thread}
              pending={props.pending}
              defaultCollapsed={props.defaultCollapsed}
              onAsk={props.onAsk}
              onStop={props.onStop}
              onSendSummaryToMain={props.onSendSummaryToMain}
              onDeleteThread={props.onDeleteThread}
              onDeleteTurn={props.onDeleteTurn}
              onOpenFile={props.onOpenFile}
              onOpenFileAtLine={props.onOpenFileAtLine}
              onFileLinkContextMenu={props.onFileLinkContextMenu}
              onOpenCustomization={props.onOpenCustomization}
              onOpenLightbox={props.onOpenLightbox}
              placeholder={props.placeholder}
            />
          )}
        </For>
      </div>
    </Show>
  );
}
