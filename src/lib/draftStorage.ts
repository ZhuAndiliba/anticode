import type { ComposerImageAttachment, QueuedMessage } from "../components/ChatComposer";
import type { ComposerDraft, FailedComposerDraft } from "./composerDraft";

type ScopeDrafts = { draft: ComposerDraft; failed?: FailedComposerDraft[]; queue?: QueuedMessage[] };

export function createDraftRestoreGate(restore: () => Promise<void>): () => Promise<void> {
  let restored = false;
  let pending: Promise<void> | undefined;
  return () => {
    if (restored) return Promise.resolve();
    return pending ??= Promise.resolve().then(restore).then(() => {
      restored = true;
    }).finally(() => {
      pending = undefined;
    });
  };
}

export function createDraftSaveReporter(onError: () => void) {
  let reported = false;
  return async (save: () => Promise<boolean>): Promise<void> => {
    try {
      if (await save()) reported = false;
    } catch {
      if (reported) return;
      reported = true;
      onError();
    }
  };
}

export function draftArchive(scopes: Record<string, ScopeDrafts>) {
  const images: Record<string, string> = Object.create(null);
  const entries = JSON.parse(JSON.stringify(scopes, (_key, value) => {
    if (value && typeof value.base64 === "string" && typeof value.previewUrl === "string") {
      const { base64, previewUrl, ...metadata } = value as ComposerImageAttachment;
      const imageRef = JSON.stringify([metadata.id, metadata.mimeType]);
      images[imageRef] = base64;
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
