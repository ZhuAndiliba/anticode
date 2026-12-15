import { invoke } from "@tauri-apps/api/core";
import { FileCode2, GitCompareArrows, RefreshCw, X } from "lucide-solid";
import { For, Show, createMemo, createSignal } from "solid-js";
import { t } from "../i18n";
import { askConfirm } from "./ConfirmDialog";
import "./DiffReview.css";

export type FileDiffItem = {
  uri: string;
  path: string;
  originalContent: string;
  modifiedContent: string;
  additions: number;
  deletions: number;
};

type DiffLine = { kind: "context" | "added" | "removed"; text: string };
type NumberedDiffLine = DiffLine & { oldLine?: number; newLine?: number };

function splitLines(content: string): string[] {
  return content.match(/[^\n]*\n|[^\n]+$/g) ?? [];
}

function matchLines(old: string[], next: string[]): DiffLine[] {
  const trace: Int32Array[] = [];
  for (let distance = 0; distance <= Math.min(old.length + next.length, 384); distance++) {
    const previous = trace[distance - 1];
    const frontier = new Int32Array(distance + 1);
    for (let i = 0; i <= distance; i++) {
      const diagonal = 2 * i - distance;
      let x = distance === 0 ? 0
        : i === 0 || (i < distance && previous[i - 1] < previous[i]) ? previous[i] : previous[i - 1] + 1;
      let y = x - diagonal;
      while (x < old.length && y < next.length && old[x] === next[y]) {
        x++;
        y++;
      }
      frontier[i] = x;
      if (x < old.length || y < next.length) continue;

      const lines: DiffLine[] = [];
      for (let d = distance; d > 0; d--) {
        const i = (x - y + d) / 2;
        const row = trace[d - 1];
        const inserted = i === 0 || (i < d && row[i - 1] < row[i]);
        const previousX = row[inserted ? i : i - 1];
        const previousY = previousX - (x - y + (inserted ? 1 : -1));
        while (x > previousX && y > previousY) {
          lines.push({ kind: "context", text: old[--x] });
          y--;
        }
        lines.push(inserted ? { kind: "added", text: next[--y] } : { kind: "removed", text: old[--x] });
      }
      while (x > 0) lines.push({ kind: "context", text: old[--x] });
      return lines.reverse();
    }
    trace.push(frontier);
  }

  return [
    ...old.map((text): DiffLine => ({ kind: "removed", text })),
    ...next.map((text): DiffLine => ({ kind: "added", text })),
  ];
}

export function unifiedLines(original: string, modified: string): DiffLine[] {
  const old = splitLines(original);
  const next = splitLines(modified);
  let prefix = 0;
  while (prefix < Math.min(old.length, next.length) && old[prefix] === next[prefix]) prefix++;
  let suffix = 0;
  while (suffix < Math.min(old.length, next.length) - prefix
    && old[old.length - suffix - 1] === next[next.length - suffix - 1]) suffix++;
  const middle = matchLines(old.slice(prefix, old.length - suffix), next.slice(prefix, next.length - suffix));
  const context = (text: string): DiffLine => ({ kind: "context", text });
  return [...old.slice(0, prefix).map(context), ...middle, ...old.slice(old.length - suffix).map(context)];
}

function displayPath(path: string, project: string) {
  const prefix = project.endsWith("/") ? project : project + "/";
  return path.startsWith(prefix) ? path.slice(prefix.length) : path;
}

export function DiffStats(props: { additions: number; deletions: number }) {
  return <span class="diff-stats">
    <span class="diff-additions" aria-label={t.diff.additions(props.additions)}>+{props.additions}</span>
    <span class="diff-stats-sep" aria-hidden="true">/</span>
    <span class="diff-deletions" aria-label={t.diff.deletions(props.deletions)}>-{props.deletions}</span>
  </span>;
}

export function DiffReview(props: {
  host: string;
  project: string;
  items: readonly FileDiffItem[];
  onItems: (items: FileDiffItem[]) => void;
  onClose: () => void;
  embedded?: boolean;
}) {
  const [selected, select] = createSignal("");
  const [busy, setBusy] = createSignal<"refresh" | "action">();
  const [error, setError] = createSignal("");
  const [applied, setApplied] = createSignal(false);
  const current = createMemo(() => props.items.find((file) => file.uri === selected()) ?? props.items[0]);
  const totals = createMemo(() =>
    props.items.reduce(
      (acc, item) => ({
        additions: acc.additions + item.additions,
        deletions: acc.deletions + item.deletions,
      }),
      { additions: 0, deletions: 0 },
    ),
  );
  const lines = createMemo<NumberedDiffLine[]>(() => {
    const file = current();
    if (!file) return [];
    let oldNum = 1;
    let newNum = 1;
    return unifiedLines(file.originalContent, file.modifiedContent).map((line) => {
      if (line.kind === "removed") {
        return { ...line, oldLine: oldNum++ };
      }
      if (line.kind === "added") {
        return { ...line, newLine: newNum++ };
      }
      return { ...line, oldLine: oldNum++, newLine: newNum++ };
    });
  });

  async function refreshItems() {
    try {
      props.onItems(await invoke<FileDiffItem[]>("get_diffs", { host: props.host, project: props.project }));
    } catch (err) {
      setError(`${t.diff.refreshError}：${String(err)}`);
    }
  }

  async function refresh() {
    if (busy()) return;
    setBusy("refresh");
    setError("");
    setApplied(false);
    try { await refreshItems(); }
    finally { setBusy(undefined); }
  }

  async function discard(uris: string[]) {
    if (busy() || !uris.length) return;
    const confirmed = await askConfirm({
      title: t.diff.discard,
      message: t.diff.confirmDiscard(uris.length),
      confirmLabel: t.diff.discard,
      tone: "danger",
    });
    if (!confirmed || busy()) return;
    setBusy("action");
    setError("");
    setApplied(false);
    try {
      await invoke("discard_diff", { host: props.host, project: props.project, uris });
      setApplied(true);
      await refreshItems();
    } catch (err) {
      setError(`${t.diff.actionError}：${String(err)}`);
    } finally {
      setBusy(undefined);
    }
  }

  function Actions(group: { label: string; uris: string[] }) {
    return <div class="diff-actions" role="group" aria-label={group.label}>
      <strong>{group.label}</strong>
      <button type="button" class="secondary diff-discard" disabled={!!busy() || !group.uris.length} onClick={() => void discard(group.uris)}>{t.diff.discard}</button>
    </div>;
  }

  return (
    <aside
      class="diff-panel"
      classList={{ embedded: !!props.embedded }}
      aria-label={t.diff.title}
      aria-busy={!!busy()}
    >
      <Show
        when={!props.embedded}
        fallback={
          <div class="diff-toolbar">
            <div class="diff-toolbar-meta">
              <span class="diff-count-badge">{t.diff.fileCount(props.items.length)}</span>
              <Show when={props.items.length > 0}>
                <DiffStats additions={totals().additions} deletions={totals().deletions} />
              </Show>
            </div>
            <button
              type="button"
              class="icon"
              title={t.diff.refresh}
              aria-label={t.diff.refresh}
              disabled={!!busy()}
              onClick={() => void refresh()}
            >
              <RefreshCw size={14} classList={{ spin: busy() === "refresh" }} />
            </button>
          </div>
        }
      >
        <header class="diff-header">
          <div><GitCompareArrows size={17} /><h2>{t.diff.title}</h2></div>
          <div>
            <button type="button" class="icon" title={t.diff.refresh} aria-label={t.diff.refresh}
              disabled={!!busy()} onClick={() => void refresh()}><RefreshCw size={15} classList={{ spin: busy() === "refresh" }} /></button>
            <button type="button" class="icon" title={t.diff.close} aria-label={t.diff.close} onClick={props.onClose}><X size={17} /></button>
          </div>
        </header>
      </Show>
      <div class="diff-status" role="status">
        {busy() === "refresh" ? t.diff.refreshing : busy() === "action" ? t.diff.applying : applied() ? t.diff.applied : ""}
      </div>
      <Show when={error()}><div class="diff-error notice" role="alert">{error()}</div></Show>
      <Show
        when={current()}
        fallback={
          <div class="diff-empty-state">
            <div class="diff-empty-icon"><GitCompareArrows size={20} /></div>
            <p class="diff-empty">{t.diff.empty}</p>
          </div>
        }
      >
        {(file) => <>
          <div class="diff-file-list" role="group" aria-label={t.diff.files}>
            <For each={props.items}>{(item) => (
              <button class="diff-file" type="button" aria-pressed={file().uri === item.uri} title={item.path} onClick={() => select(item.uri)}>
                <FileCode2 size={14} />
                <span class="diff-file-path">{displayPath(item.path, props.project)}</span>
                <DiffStats additions={item.additions} deletions={item.deletions} />
              </button>
            )}</For>
          </div>
          <Actions label={t.diff.batchActions} uris={props.items.map((item) => item.uri)} />
          <div class="diff-preview-title" title={file().path}>
            <strong>{displayPath(file().path, props.project)}</strong>
            <span>{t.diff.unified}</span>
          </div>
          <div class="diff-lines" tabIndex={0} aria-label={t.diff.unified}>
            <Show
              when={lines().some((line) => line.kind !== "context")}
              fallback={
                <div class="diff-empty-state compact">
                  <p class="diff-empty">{t.diff.noLines}</p>
                </div>
              }
            >
              <For each={lines()}>{(line) => (
                <div class={`diff-line diff-line-numbered diff-line-${line.kind}`}>
                  <span class="diff-line-num" aria-hidden="true">{line.oldLine ?? ""}</span>
                  <span class="diff-line-num" aria-hidden="true">{line.newLine ?? ""}</span>
                  <span class="diff-line-sign" aria-hidden="true">{line.kind === "added" ? "+" : line.kind === "removed" ? "-" : " "}</span>
                  <code>{line.text.replace(/\r?\n$/, "")}</code>
                </div>
              )}</For>
            </Show>
          </div>
          <Actions label={t.diff.fileActions} uris={[file().uri]} />
        </>}
      </Show>
    </aside>
  );
}
