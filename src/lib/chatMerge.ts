export type MergeableMessageImage = {
  index: number;
  name: string;
  mimeType: string;
  dataUrl: string;
  path?: string;
};

export type MergeableActivity = {
  kind: string;
  text: string;
};

export type MergeableSegment =
  | { kind: "text"; text: string }
  | { kind: "tools"; summary: string; items: readonly string[] }
  | { kind: "event"; label: string; detail?: string | null }
  | {
      kind: "task";
      taskId: string;
      title: string;
      command?: string | null;
      status: string;
      duration?: string | null;
      exitCode?: number | null;
      logPath?: string | null;
      output?: string | null;
    };

export type MergeableMessage = {
  role: string;
  text: string;
  cancelled?: boolean | null;
  images?: readonly MergeableMessageImage[] | null;
  preserveImages?: boolean | null;
  activities?: readonly MergeableActivity[] | null;
  toolCount?: number | null;
  segments?: readonly MergeableSegment[] | null;
  stepIndex?: number | null;
};

function sameImages(
  a?: readonly MergeableMessageImage[] | null,
  b?: readonly MergeableMessageImage[] | null,
): boolean {
  const al = a?.length ?? 0;
  const bl = b?.length ?? 0;
  if (al !== bl) return false;
  for (let i = 0; i < al; i++) {
    const x = a![i];
    const y = b![i];
    if (
      x.index !== y.index ||
      x.name !== y.name ||
      x.mimeType !== y.mimeType ||
      x.dataUrl !== y.dataUrl ||
      (x.path ?? "") !== (y.path ?? "")
    ) {
      return false;
    }
  }
  return true;
}

function sameActivities(
  a?: readonly MergeableActivity[] | null,
  b?: readonly MergeableActivity[] | null,
): boolean {
  const al = a?.length ?? 0;
  const bl = b?.length ?? 0;
  if (al !== bl) return false;
  for (let i = 0; i < al; i++) {
    if (a![i].kind !== b![i].kind || a![i].text !== b![i].text) return false;
  }
  return true;
}

function sameSegments(
  a?: readonly MergeableSegment[] | null,
  b?: readonly MergeableSegment[] | null,
): boolean {
  const al = a?.length ?? 0;
  const bl = b?.length ?? 0;
  if (al !== bl) return false;
  for (let i = 0; i < al; i++) {
    const x = a![i];
    const y = b![i];
    if (x.kind !== y.kind) return false;
    if (x.kind === "text" && y.kind === "text") {
      if (x.text !== y.text) return false;
    } else if (x.kind === "tools" && y.kind === "tools") {
      if (x.summary !== y.summary || x.items.length !== y.items.length) return false;
      for (let j = 0; j < x.items.length; j++) {
        if (x.items[j] !== y.items[j]) return false;
      }
    } else if (x.kind === "event" && y.kind === "event") {
      if (x.label !== y.label || x.detail !== y.detail) return false;
    } else if (x.kind === "task" && y.kind === "task") {
      if (
        x.taskId !== y.taskId ||
        x.title !== y.title ||
        x.command !== y.command ||
        x.status !== y.status ||
        x.duration !== y.duration ||
        x.exitCode !== y.exitCode ||
        x.logPath !== y.logPath ||
        x.output !== y.output
      ) {
        return false;
      }
    }
  }
  return true;
}

export function sameMessageValue(a: MergeableMessage, b: MergeableMessage): boolean {
  if (a === b) return true;
  if (
    a.role !== b.role ||
    a.text !== b.text ||
    Boolean(a.cancelled) !== Boolean(b.cancelled) ||
    (a.toolCount ?? 0) !== (b.toolCount ?? 0) ||
    a.stepIndex !== b.stepIndex
  ) {
    return false;
  }
  return (
    sameImages(a.images, b.images) &&
    sameActivities(a.activities, b.activities) &&
    sameSegments(a.segments, b.segments)
  );
}

/**
 * Reuses object references for unchanged historical messages when a fresh snapshot arrives,
 * preventing SolidJS `<For>` from re-parsing Markdown and recreating DOM nodes for untouched turns.
 */
export function reconcileSnapshotMessages<T extends MergeableMessage>(
  prev: readonly T[],
  next: readonly T[],
): T[] {
  if (prev.length === 0) return next.slice();
  const out = new Array<T>(next.length);
  for (let i = 0; i < next.length; i++) {
    const incoming = next[i];
    const existing = prev[i];
    out[i] = existing && sameMessageValue(existing, incoming) ? existing : incoming;
  }
  return out;
}

/**
 * Solid stores shallow-merge objects written at a path, and the backend omits empty fields,
 * so wire fields that disappeared from `next` must be cleared explicitly or they linger on
 * screen. Client-only fields such as `cancelled` are left alone.
 */
const OMITTED_WHEN_EMPTY = [
  "images",
  "preserveImages",
  "activities",
  "toolCount",
  "segments",
  "stepIndex",
] as const;

export function replaceMessagePatch<T extends MergeableMessage>(prev: T | undefined, next: T): T {
  if (!prev) return next;
  let patch: Record<string, unknown> | null = null;
  for (const key of OMITTED_WHEN_EMPTY) {
    if (key in prev && !(key in next)) {
      patch ??= { ...next };
      patch[key] = undefined;
    }
  }
  return (patch ?? next) as T;
}
