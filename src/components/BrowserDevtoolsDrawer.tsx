import {
  AlertCircle,
  AlertTriangle,
  ArrowLeft,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  Info,
  MessageSquare,
  Trash2,
  X,
} from "lucide-solid";
import { For, Show, createEffect, createMemo, createSignal } from "solid-js";
import { copyText } from "../lib/clipboard";
import {
  filterConsoleEntries,
  filterNetworkEntries,
  formatConsoleCitation,
  formatNetworkCitation,
  formatRecentErrorsCitation,
  isNetworkEntryFailed,
  networkStatusTone,
  redactSensitiveHeaders,
  type BrowserConsoleEntry,
  type BrowserDebugCitation,
  type BrowserNetworkEntry,
  type ConsoleLevelFilter,
  type NetworkKindFilter,
} from "../lib/browserDevtools";
import { browserPanelText as zh } from "../locales/zh-CN";
import { formatBytes } from "../types";
import { ResizeHandle } from "./ResizeHandle";
import { Badge, Button, ICON_SIZE, IconButton, Input } from "./ui";
import "./BrowserDevtoolsDrawer.css";

export type BrowserDevtoolsDrawerProps = {
  open: boolean;
  height: number;
  pageUrl: string;
  consoleEntries: readonly BrowserConsoleEntry[];
  networkEntries: readonly BrowserNetworkEntry[];
  preserveLog: boolean;
  onTogglePreserveLog: (next: boolean) => void;
  onClearConsole: () => void;
  onClearNetwork: () => void;
  onFetchNetworkBody: (requestId: string) => Promise<{ body: string; truncated: boolean } | null>;
  onCiteToComposer: (citation: BrowserDebugCitation) => void;
  onOpenSourceLocation?: (sourceUrl: string, line?: number | null, col?: number | null) => void;
  onResizeHeight: (delta: number) => void;
  onResetHeight: () => void;
  onClose: () => void;
};

type DrawerTab = "console" | "network";
type NetDetailTab = "overview" | "payload" | "response";

function formatShortTime(tsMs: number): string {
  try {
    const d = new Date(tsMs);
    return d.toTimeString().slice(0, 8);
  } catch {
    return "";
  }
}

function shortUrlDisplay(rawUrl: string): string {
  try {
    const u = new URL(rawUrl);
    return `${u.pathname}${u.search}` || u.href;
  } catch {
    return rawUrl;
  }
}

export function BrowserDevtoolsDrawer(props: BrowserDevtoolsDrawerProps) {
  const [subTab, setSubTab] = createSignal<DrawerTab>("console");
  const [consoleFilter, setConsoleFilter] = createSignal<ConsoleLevelFilter>("all");
  const [consoleQuery, setConsoleQuery] = createSignal("");
  const [expandedConsoleIds, setExpandedConsoleIds] = createSignal<Set<string>>(new Set());

  const [networkFilter, setNetworkFilter] = createSignal<NetworkKindFilter>("all");
  const [networkQuery, setNetworkQuery] = createSignal("");
  const [selectedReqId, setSelectedReqId] = createSignal<string | null>(null);
  const [netDetailTab, setNetDetailTab] = createSignal<NetDetailTab>("overview");
  const [loadingBodyId, setLoadingBodyId] = createSignal<string | null>(null);
  const [copiedId, setCopiedId] = createSignal<string | null>(null);

  const consoleErrorCount = createMemo(
    () => props.consoleEntries.filter((e) => e.level === "error").length,
  );
  const networkFailedCount = createMemo(
    () => props.networkEntries.filter((e) => isNetworkEntryFailed(e)).length,
  );

  const visibleConsole = createMemo(() =>
    filterConsoleEntries(props.consoleEntries, {
      level: consoleFilter(),
      query: consoleQuery(),
    }),
  );

  const visibleNetwork = createMemo(() =>
    filterNetworkEntries(props.networkEntries, {
      kind: networkFilter(),
      query: networkQuery(),
    }),
  );

  const selectedRequest = createMemo(() => {
    const id = selectedReqId();
    if (!id) return null;
    return props.networkEntries.find((e) => e.requestId === id) ?? null;
  });

  createEffect(() => {
    if (props.consoleEntries.length === 0 && expandedConsoleIds().size > 0) {
      setExpandedConsoleIds(new Set<string>());
    }
  });

  createEffect(() => {
    const id = selectedReqId();
    if (id && !props.networkEntries.some((e) => e.requestId === id)) {
      setSelectedReqId(null);
      if (loadingBodyId() === id) setLoadingBodyId(null);
    }
  });

  function toggleConsoleExpand(id: string) {
    setExpandedConsoleIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  async function handleSelectRequest(entry: BrowserNetworkEntry) {
    setSelectedReqId(entry.requestId);
    if (entry.responseBody == null && !entry.failed && entry.status != null) {
      setLoadingBodyId(entry.requestId);
      try {
        await props.onFetchNetworkBody(entry.requestId);
      } finally {
        if (loadingBodyId() === entry.requestId) setLoadingBodyId(null);
      }
    }
  }

  async function handleCopyText(id: string, text: string) {
    const ok = await copyText(text);
    if (!ok) return;
    setCopiedId(id);
    window.setTimeout(() => {
      if (copiedId() === id) setCopiedId(null);
    }, 1500);
  }

  function handleCiteRecentErrors() {
    const summary = formatRecentErrorsCitation(
      props.consoleEntries,
      props.networkEntries,
      props.pageUrl,
    );
    if (summary) {
      props.onCiteToComposer(summary);
    }
  }

  return (
    <Show when={props.open}>
      <section
        class="bdt-drawer"
        aria-label={zh.devtoolsAriaLabel}
        style={{ height: `${props.height}px` }}
      >
        <ResizeHandle
          direction="vertical"
          ariaLabel={zh.devtoolsResizeAria}
          onResize={(delta) => props.onResizeHeight(-delta)}
          onReset={props.onResetHeight}
        />

        <div class="bdt-toolbar">
          <div class="bdt-segmented" role="tablist">
            <button
              type="button"
              role="tab"
              class="bdt-seg-btn"
              classList={{ "is-active": subTab() === "console" }}
              aria-selected={subTab() === "console"}
              onClick={() => setSubTab("console")}
            >
              <span>{zh.devtoolsConsoleTab}</span>
              <Show when={consoleErrorCount() > 0}>
                <Badge tone="danger">{consoleErrorCount()}</Badge>
              </Show>
            </button>
            <button
              type="button"
              role="tab"
              class="bdt-seg-btn"
              classList={{ "is-active": subTab() === "network" }}
              aria-selected={subTab() === "network"}
              onClick={() => setSubTab("network")}
            >
              <span>{zh.devtoolsNetworkTab}</span>
              <Show when={networkFailedCount() > 0}>
                <Badge tone="danger">{networkFailedCount()}</Badge>
              </Show>
            </button>
          </div>

          <div class="bdt-filters">
            <Show
              when={subTab() === "console"}
              fallback={
                <>
                  <For
                    each={[
                      { id: "all" as const, label: zh.devtoolsNetAll },
                      { id: "fetch" as const, label: zh.devtoolsNetFetch },
                      { id: "doc" as const, label: zh.devtoolsNetDoc },
                      { id: "asset" as const, label: zh.devtoolsNetAsset },
                      { id: "failed" as const, label: zh.devtoolsNetFailed },
                    ]}
                  >
                    {(item) => (
                      <button
                        type="button"
                        class="bdt-filter-chip"
                        classList={{ "is-active": networkFilter() === item.id }}
                        onClick={() => setNetworkFilter(item.id)}
                      >
                        {item.label}
                      </button>
                    )}
                  </For>
                  <Input
                    size="sm"
                    class="bdt-search"
                    placeholder={zh.devtoolsSearchNetworkPlaceholder}
                    value={networkQuery()}
                    onInput={(e) => setNetworkQuery(e.currentTarget.value)}
                  />
                </>
              }
            >
              <For
                each={[
                  { id: "all" as const, label: zh.devtoolsFilterAll },
                  { id: "error" as const, label: zh.devtoolsFilterError },
                  { id: "warn" as const, label: zh.devtoolsFilterWarn },
                  { id: "log" as const, label: zh.devtoolsFilterLog },
                ]}
              >
                {(item) => (
                  <button
                    type="button"
                    class="bdt-filter-chip"
                    classList={{ "is-active": consoleFilter() === item.id }}
                    onClick={() => setConsoleFilter(item.id)}
                  >
                    {item.label}
                  </button>
                )}
              </For>
              <Input
                size="sm"
                class="bdt-search"
                placeholder={zh.devtoolsSearchConsolePlaceholder}
                value={consoleQuery()}
                onInput={(e) => setConsoleQuery(e.currentTarget.value)}
              />
            </Show>
          </div>

          <div class="bdt-actions">
            <Show when={consoleErrorCount() + networkFailedCount() > 0}>
              <Button size="sm" variant="secondary" onClick={handleCiteRecentErrors}>
                <MessageSquare size={ICON_SIZE.xs} />
                <span>{zh.devtoolsCiteRecentErrors}</span>
              </Button>
            </Show>
            <label class="bdt-preserve">
              <input
                type="checkbox"
                checked={props.preserveLog}
                onChange={(e) => props.onTogglePreserveLog(e.currentTarget.checked)}
              />
              <span>{zh.devtoolsPreserveLog}</span>
            </label>
            <IconButton
              size="sm"
              variant="ghost"
              label={zh.devtoolsClear}
              onClick={() => {
                if (subTab() === "console") props.onClearConsole();
                else {
                  setSelectedReqId(null);
                  props.onClearNetwork();
                }
              }}
            >
              <Trash2 size={ICON_SIZE.xs} />
            </IconButton>
            <IconButton size="sm" variant="ghost" label={zh.devtoolsToggle} onClick={props.onClose}>
              <X size={ICON_SIZE.xs} />
            </IconButton>
          </div>
        </div>

        <div class="bdt-body">
          {/* Console Tab */}
          <Show when={subTab() === "console"}>
            <div class="bdt-list" role="log" aria-live="off">
              <Show
                when={visibleConsole().length > 0}
                fallback={<div class="bdt-empty">{zh.devtoolsConsoleEmpty}</div>}
              >
                <For each={visibleConsole()}>
                  {(entry) => {
                    const expanded = () => expandedConsoleIds().has(entry.id);
                    return (
                      <div class={`bdt-console-row bdt-level--${entry.level}`}>
                        <div class="bdt-console-main">
                          <Show
                            when={entry.stack}
                            fallback={
                              <span class="bdt-console-icon" aria-hidden="true">
                                <Show when={entry.level === "error"}>
                                  <AlertCircle size={ICON_SIZE.xs} />
                                </Show>
                                <Show when={entry.level === "warn"}>
                                  <AlertTriangle size={ICON_SIZE.xs} />
                                </Show>
                                <Show when={entry.level !== "error" && entry.level !== "warn"}>
                                  <Info size={ICON_SIZE.xs} />
                                </Show>
                              </span>
                            }
                          >
                            <button
                              type="button"
                              class="bdt-console-expand"
                              aria-expanded={expanded()}
                              onClick={() => toggleConsoleExpand(entry.id)}
                            >
                              <Show when={expanded()} fallback={<ChevronRight size={ICON_SIZE.xs} />}>
                                <ChevronDown size={ICON_SIZE.xs} />
                              </Show>
                            </button>
                          </Show>

                          <Show when={entry.repeatCount > 1}>
                            <Badge tone={entry.level === "error" ? "danger" : "muted"}>
                              ×{entry.repeatCount}
                            </Badge>
                          </Show>

                          <span class="bdt-console-text">{entry.text}</span>

                          <Show when={entry.sourceUrl}>
                            {(src) => (
                              <button
                                type="button"
                                class="bdt-source-link"
                                title={src()}
                                onClick={() =>
                                  props.onOpenSourceLocation?.(
                                    src(),
                                    entry.lineNumber,
                                    entry.columnNumber,
                                  )
                                }
                              >
                                {shortUrlDisplay(src())}
                                {entry.lineNumber != null ? `:${entry.lineNumber}` : ""}
                              </button>
                            )}
                          </Show>

                          <span class="bdt-time">{formatShortTime(entry.timestampMs)}</span>

                          <div class="bdt-row-actions">
                            <IconButton
                              size="sm"
                              variant="ghost"
                              label={zh.devtoolsCiteItem}
                              onClick={() =>
                                props.onCiteToComposer(formatConsoleCitation(entry, props.pageUrl))
                              }
                            >
                              <MessageSquare size={ICON_SIZE.xs} />
                            </IconButton>
                            <IconButton
                              size="sm"
                              variant="ghost"
                              label={zh.devtoolsCopyItem}
                              onClick={() =>
                                void handleCopyText(
                                  entry.id,
                                  entry.stack ? `${entry.text}\n${entry.stack}` : entry.text,
                                )
                              }
                            >
                              <Show when={copiedId() === entry.id} fallback={<Copy size={ICON_SIZE.xs} />}>
                                <Check size={ICON_SIZE.xs} />
                              </Show>
                            </IconButton>
                          </div>
                        </div>

                        <Show when={expanded() && entry.stack}>
                          <pre class="bdt-stack">{entry.stack}</pre>
                        </Show>
                      </div>
                    );
                  }}
                </For>
              </Show>
            </div>
          </Show>

          {/* Network Tab */}
          <Show when={subTab() === "network"}>
            <div class="bdt-network-split" classList={{ "has-detail": Boolean(selectedRequest()) }}>
              <div class="bdt-network-list">
                <Show
                  when={visibleNetwork().length > 0}
                  fallback={<div class="bdt-empty">{zh.devtoolsNetworkEmpty}</div>}
                >
                  <For each={visibleNetwork()}>
                    {(req) => (
                      <div
                        class="bdt-net-row"
                        classList={{
                          "is-selected": selectedReqId() === req.requestId,
                          "is-failed": isNetworkEntryFailed(req),
                        }}
                        onClick={() => void handleSelectRequest(req)}
                      >
                        <Badge tone={networkStatusTone(req.status, req.failed)}>
                          {req.failed ? "ERR" : req.status ?? "…"}
                        </Badge>
                        <span class="bdt-net-method">{req.method}</span>
                        <span class="bdt-net-url" title={req.url}>
                          {shortUrlDisplay(req.url)}
                        </span>
                        <span class="bdt-net-meta">
                          {req.encodedDataLength != null ? formatBytes(req.encodedDataLength) : ""}
                        </span>
                        <span class="bdt-net-meta">
                          {req.durationMs != null ? `${Math.round(req.durationMs)}ms` : ""}
                        </span>
                        <div class="bdt-row-actions">
                          <IconButton
                            size="sm"
                            variant="ghost"
                            label={zh.devtoolsCiteItem}
                            onClick={(e) => {
                              e.stopPropagation();
                              props.onCiteToComposer(formatNetworkCitation(req, props.pageUrl));
                            }}
                          >
                            <MessageSquare size={ICON_SIZE.xs} />
                          </IconButton>
                        </div>
                      </div>
                    )}
                  </For>
                </Show>
              </div>

              <Show when={selectedRequest()}>
                {(req) => (
                  <div class="bdt-network-detail">
                    <div class="bdt-net-detail-head">
                      <IconButton
                        size="sm"
                        variant="ghost"
                        class="bdt-net-back"
                        label={zh.devtoolsNetBackList}
                        onClick={() => setSelectedReqId(null)}
                      >
                        <ArrowLeft size={ICON_SIZE.xs} />
                      </IconButton>
                      <div class="bdt-net-detail-tabs">
                        <For
                          each={[
                            { id: "overview" as const, label: zh.devtoolsNetOverview },
                            { id: "payload" as const, label: zh.devtoolsNetPayload },
                            { id: "response" as const, label: zh.devtoolsNetResponse },
                          ]}
                        >
                          {(tItem) => (
                            <button
                              type="button"
                              class="bdt-filter-chip"
                              classList={{ "is-active": netDetailTab() === tItem.id }}
                              onClick={() => setNetDetailTab(tItem.id)}
                            >
                              {tItem.label}
                            </button>
                          )}
                        </For>
                      </div>
                      <Button
                        size="sm"
                        variant="secondary"
                        onClick={() =>
                          props.onCiteToComposer(formatNetworkCitation(req(), props.pageUrl))
                        }
                      >
                        <MessageSquare size={ICON_SIZE.xs} />
                        {zh.devtoolsCiteItem}
                      </Button>
                    </div>

                    <div class="bdt-net-detail-body">
                      <Show when={netDetailTab() === "overview"}>
                        <div class="bdt-kv-line">
                          <strong>{req().method}</strong>
                          <code>{req().url}</code>
                        </div>
                        <Show when={req().errorText}>
                          {(err) => <div class="bdt-net-err">{err()}</div>}
                        </Show>
                        <Show when={Object.keys(req().requestHeaders ?? {}).length > 0}>
                          <h5 class="bdt-detail-subhead">{zh.devtoolsNetReqHeaders}</h5>
                          <div class="bdt-headers-list">
                            <For each={Object.entries(redactSensitiveHeaders(req().requestHeaders))}>
                              {([k, v]) => (
                                <div class="bdt-header-row">
                                  <span class="bdt-header-k">{k}</span>
                                  <span class="bdt-header-v">{v}</span>
                                </div>
                              )}
                            </For>
                          </div>
                        </Show>
                        <Show when={Object.keys(req().responseHeaders ?? {}).length > 0}>
                          <h5 class="bdt-detail-subhead">{zh.devtoolsNetResHeaders}</h5>
                          <div class="bdt-headers-list">
                            <For each={Object.entries(redactSensitiveHeaders(req().responseHeaders))}>
                              {([k, v]) => (
                                <div class="bdt-header-row">
                                  <span class="bdt-header-k">{k}</span>
                                  <span class="bdt-header-v">{v}</span>
                                </div>
                              )}
                            </For>
                          </div>
                        </Show>
                      </Show>

                      <Show when={netDetailTab() === "payload"}>
                        <Show
                          when={req().postData}
                          fallback={<div class="bdt-empty">{zh.devtoolsNetNoPayload}</div>}
                        >
                          <pre class="bdt-pre">{req().postData}</pre>
                        </Show>
                      </Show>

                      <Show when={netDetailTab() === "response"}>
                        <Show
                          when={loadingBodyId() !== req().requestId}
                          fallback={<div class="bdt-empty">{zh.devtoolsNetLoadingBody}</div>}
                        >
                          <Show
                            when={req().responseBody}
                            fallback={<div class="bdt-empty">{zh.devtoolsNetNoBody}</div>}
                          >
                            <Show when={req().responseBodyTruncated}>
                              <div class="bdt-trunc-hint">{zh.devtoolsNetTruncated}</div>
                            </Show>
                            <pre class="bdt-pre">{req().responseBody}</pre>
                          </Show>
                        </Show>
                      </Show>
                    </div>
                  </div>
                )}
              </Show>
            </div>
          </Show>
        </div>
      </section>
    </Show>
  );
}
