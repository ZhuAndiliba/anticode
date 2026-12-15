import { ChevronRight, Terminal, Wrench } from "lucide-solid";
import { For, Match, Show, Switch, createSignal, type JSX } from "solid-js";
import { MarkdownMessage, type FileLinkInfo } from "./MarkdownMessage";
import "./AssistantTimeline.css";

export type HistorySegment =
  | { kind: "text"; text: string }
  | { kind: "tools"; summary: string; items: string[] }
  | { kind: "event"; label: string; detail?: string | null };

export type AssistantTimelineProps = {
  segments: readonly HistorySegment[];
  streaming?: boolean;
  onOpenFile?: (path: string) => void;
  onOpenFileAtLine?: (info: FileLinkInfo) => void;
  onFileLinkContextMenu?: (info: FileLinkInfo, event: MouseEvent) => void;
  onOpenSwarm?: (target?: string) => void;
  onOpenConversation?: (conversationId: string) => void;
  onForkHere?: () => void;
  onQuote?: (text: string) => void;
  onAskBtw?: (text: string) => void;
};

function ToolBatchRow(props: { summary: string; items: readonly string[] }): JSX.Element {
  const [open, setOpen] = createSignal(false);
  return (
    <div class="ag-tl-group" classList={{ "is-open": open() }}>
      <button
        type="button"
        class="ag-tl-toggle"
        aria-expanded={open()}
        onClick={() => setOpen((v) => !v)}
      >
        <span class="ag-tl-toggle-label">{props.summary}</span>
        <ChevronRight size={13} class="ag-tl-chevron" classList={{ "is-open": open() }} />
      </button>
      <Show when={open() && props.items.length > 0}>
        <div class="ag-tl-rail">
          <For each={props.items}>
            {(item) => (
              <div class="ag-tl-rail-item">
                <Wrench size={12} class="ag-tl-rail-icon" />
                <span>{item}</span>
              </div>
            )}
          </For>
        </div>
      </Show>
    </div>
  );
}

function EventRow(props: { label: string; detail?: string | null }): JSX.Element {
  const [open, setOpen] = createSignal(false);
  const hasDetail = () => Boolean(props.detail && props.detail.trim());
  return (
    <div class="ag-tl-group" classList={{ "is-open": open() }}>
      <Show
        when={hasDetail()}
        fallback={
          <div class="ag-tl-event-static">
            <Terminal size={12} class="ag-tl-rail-icon" />
            <span>{props.label}</span>
          </div>
        }
      >
        <button
          type="button"
          class="ag-tl-toggle ag-tl-event-toggle"
          aria-expanded={open()}
          onClick={() => setOpen((v) => !v)}
        >
          <span class="ag-tl-toggle-label">{props.label}</span>
          <ChevronRight size={13} class="ag-tl-chevron" classList={{ "is-open": open() }} />
        </button>
        <Show when={open()}>
          <div class="ag-tl-rail">
            <div class="ag-tl-event-detail">{props.detail}</div>
          </div>
        </Show>
      </Show>
    </div>
  );
}

export function AssistantTimeline(props: AssistantTimelineProps): JSX.Element {
  const lastTextIndex = () => {
    for (let i = props.segments.length - 1; i >= 0; i--) {
      if (props.segments[i].kind === "text") return i;
    }
    return -1;
  };

  return (
    <div class="ag-timeline">
      <For each={props.segments}>
        {(seg, idx) => (
          <Switch>
            <Match when={seg.kind === "text"}>
              {(() => {
                const textSeg = seg as Extract<HistorySegment, { kind: "text" }>;
                const isLast = () => idx() === lastTextIndex();
                return (
                  <div class="ag-tl-text">
                    <MarkdownMessage
                      role="assistant"
                      text={textSeg.text}
                      streaming={Boolean(props.streaming && isLast())}
                      showSuggestions={false}
                      showActions={!props.streaming && Boolean(textSeg.text)}
                      onOpenFile={props.onOpenFile}
                      onOpenFileAtLine={props.onOpenFileAtLine}
                      onFileLinkContextMenu={props.onFileLinkContextMenu}
                      onOpenSwarm={props.onOpenSwarm}
                      onOpenConversation={props.onOpenConversation}
                      onForkHere={isLast() ? props.onForkHere : undefined}
                      onQuote={props.onQuote}
                      onAskBtw={props.onAskBtw}
                    />
                  </div>
                );
              })()}
            </Match>
            <Match when={seg.kind === "tools"}>
              {(() => {
                const toolSeg = seg as Extract<HistorySegment, { kind: "tools" }>;
                return <ToolBatchRow summary={toolSeg.summary} items={toolSeg.items} />;
              })()}
            </Match>
            <Match when={seg.kind === "event"}>
              {(() => {
                const evSeg = seg as Extract<HistorySegment, { kind: "event" }>;
                return <EventRow label={evSeg.label} detail={evSeg.detail} />;
              })()}
            </Match>
          </Switch>
        )}
      </For>
    </div>
  );
}
