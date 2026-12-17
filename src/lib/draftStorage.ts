import type { ComposerImageAttachment, QueuedMessage } from "../components/ChatComposer";
import type { ComposerDraft, FailedComposerDraft } from "./composerDraft";

type ScopeDrafts = { draft: ComposerDraft; failed?: FailedComposerDraft[]; queue?: QueuedMessage[] };
export type DraftSnapshot = { revision: string; store: ReturnType<typeof draftArchive> | null };
export type DraftMutation = { status: "applied" | "conflict"; revision: string };

export function findRestoredTemporaryCascadeId(
  keys: Iterable<string>,
  host: string,
  project: string,
): string | undefined {
  if (!host || !project) return undefined;
  let legacy: string | undefined;
  for (const key of keys) {
    try {
      const parsed = JSON.parse(key);
      if (!Array.isArray(parsed) || parsed.length !== 3) continue;
      const [itemHost, itemProject, itemCascade] = parsed;
      if (itemHost !== host || itemProject !== project || typeof itemCascade !== "string") continue;
      if (itemCascade.startsWith("__new__:")) return itemCascade;
      if (itemCascade === "__new__") legacy = itemCascade;
    } catch {
      // Ignore malformed keys
    }
  }
  return legacy;
}

function comparableDraft(draft: ComposerDraft) {
  return [draft.rawText, draft.ordered, draft.images, draft.quotes, draft.pastedBlocks];
}

export function draftContents(scopes: Record<string, ScopeDrafts>): string {
  return JSON.stringify(Object.fromEntries(Object.entries(scopes).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
    .map(([key, { draft, failed, queue }]) => [key, [comparableDraft(draft), failed ?? [], queue ?? []]])));
}

export function captureDraftRemoval(scopes: Record<string, ScopeDrafts>) {
  const captured = new Map(Object.entries(scopes).map(([key, entry]) => [key, {
    draft: JSON.stringify(comparableDraft(entry.draft)),
    failed: new Map(entry.failed?.map((item) => [item.id, JSON.stringify(item)])),
    queue: new Map(entry.queue?.map((item) => [item.id, JSON.stringify(item)])),
  }]));
  function remaining<T extends { id: string }>(items: T[] | undefined, before: Map<string, string>) {
    if (!items?.length || !before.size) return items;
    const next = items.filter((item) => before.get(item.id) !== JSON.stringify(item));
    return next.length === items.length ? items : next;
  }
  return (key: string, current: ScopeDrafts): ScopeDrafts => {
    const previous = captured.get(key);
    if (!previous) return current;
    return {
      draft: previous.draft === JSON.stringify(comparableDraft(current.draft))
        ? { rawText: "", images: [], quotes: [], pastedBlocks: [] }
        : current.draft,
      failed: remaining(current.failed, previous.failed),
      queue: remaining(current.queue, previous.queue),
    };
  };
}

export function createDraftRestoreGate(restore: () => Promise<boolean | void>): () => Promise<boolean> {
  let restored = false;
  let pending: Promise<boolean> | undefined;
  return () => {
    if (restored) return Promise.resolve(true);
    return pending ??= Promise.resolve().then(restore).then((result) => {
      restored = result !== false;
      return restored;
    }).finally(() => {
      pending = undefined;
    });
  };
}

export type DraftSaveOutcome = "saved" | "disabled" | "failed";

export function createDraftSaveReporter(onError: () => void) {
  let reported = false;
  return async (save: () => Promise<boolean>, notify = true): Promise<DraftSaveOutcome> => {
    try {
      if (!await save()) return "disabled";
      reported = false;
      return "saved";
    } catch {
      if (notify && !reported) {
        reported = true;
        onError();
      }
      return "failed";
    }
  };
}

export async function allowExitAfterDraftSave(
  save: () => Promise<DraftSaveOutcome>,
  onFailure: () => Promise<"retry" | "cancel" | "discard">,
  close: () => Promise<void>,
): Promise<void> {
  while (await save() === "failed") {
    const choice = await onFailure();
    if (choice === "cancel") return;
    if (choice === "discard") break;
  }
  await close();
}

export function draftArchive(scopes: Record<string, ScopeDrafts>) {
  const images: Record<string, string> = Object.create(null);
  const refs = new Map<string, string>();
  const entries = JSON.parse(JSON.stringify(scopes, (_key, value) => {
    if (value && typeof value.base64 === "string" && typeof value.previewUrl === "string") {
      const { base64, previewUrl, ...metadata } = value as ComposerImageAttachment;
      let imageRef = refs.get(base64);
      if (imageRef === undefined) {
        imageRef = String(refs.size);
        refs.set(base64, imageRef);
        images[imageRef] = base64;
      }
      return { ...metadata, imageRef };
    }
    return value;
  })) as Record<string, unknown>;
  return { version: 1 as const, entries, images };
}

export function unpackDraftArchive(archive: ReturnType<typeof draftArchive>): Record<string, ScopeDrafts> {
  if (archive.version !== 1) throw new Error("Unsupported draft archive");
  return JSON.parse(JSON.stringify(archive.entries), (_key, value) => {
    if (value && typeof value.imageRef === "string") {
      const { imageRef, ...metadata } = value;
      if (!Object.hasOwn(archive.images, imageRef)) throw new Error("Missing draft image");
      const base64 = archive.images[imageRef];
      return { ...metadata, base64, previewUrl: `data:${metadata.mimeType};base64,${base64}` };
    }
    return value;
  });
}
