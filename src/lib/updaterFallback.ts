import type { UpdateChannel } from "../types";

export type SignedUpdateInfo = {
  updateId: number;
  currentVersion: string;
  version: string;
  date?: string | null;
  body?: string | null;
  channel: UpdateChannel;
};

export type UpdateDownloadEvent =
  | { event: "Started"; data: { contentLength?: number | null } }
  | { event: "Progress"; data: { chunkLength: number } }
  | { event: "Finished" };

export type FallbackUpdateCheck = {
  status: "upToDate" | "updateAvailable";
  currentVersion: string;
  latestVersion?: string | null;
  releaseUrl: string;
  notes?: string | null;
  publishedAt?: string | null;
};

export type ManualUpdateInfo = {
  version: string;
  releaseUrl: string;
  notes?: string;
};

export type ResolvedUpdateOutcome<TSigned> =
  | { kind: "signed"; update: TSigned }
  | { kind: "manual"; update: ManualUpdateInfo }
  | { kind: "upToDate"; version: string }
  | { kind: "error"; detail?: string };

export function extractUpdaterErrorDetail(err: unknown): string | undefined {
  let raw = "";
  if (typeof err === "string") {
    raw = err;
  } else if (err && typeof err === "object" && "message" in err && typeof (err as { message?: unknown }).message === "string") {
    raw = (err as { message: string }).message;
  }
  const cleaned = raw.replace(/\s+/g, " ").trim();
  if (!cleaned) return undefined;
  return cleaned.length > 180 ? `${cleaned.slice(0, 179)}…` : cleaned;
}

export async function resolveUpdateCheck<TSigned>(deps: {
  checkSigned: () => Promise<TSigned | null | undefined>;
  checkFallback: () => Promise<FallbackUpdateCheck>;
  currentVersion: string;
}): Promise<ResolvedUpdateOutcome<TSigned>> {
  try {
    const candidate = await deps.checkSigned();
    if (candidate) {
      return { kind: "signed", update: candidate };
    }
    return { kind: "upToDate", version: deps.currentVersion };
  } catch {
    try {
      const fallback = await deps.checkFallback();
      if (fallback.status === "updateAvailable" && fallback.latestVersion) {
        return {
          kind: "manual",
          update: {
            version: fallback.latestVersion,
            releaseUrl: fallback.releaseUrl,
            notes: fallback.notes || undefined,
          },
        };
      }
      return {
        kind: "upToDate",
        version: fallback.currentVersion || deps.currentVersion,
      };
    } catch (fallbackErr) {
      const detail = extractUpdaterErrorDetail(fallbackErr);
      return detail ? { kind: "error", detail } : { kind: "error" };
    }
  }
}

export function shouldSurfaceUpdaterStatus(opts: {
  manual: boolean;
  isPanel: boolean;
  dialogOpen: boolean;
}): boolean {
  return opts.manual || opts.isPanel || opts.dialogOpen;
}
