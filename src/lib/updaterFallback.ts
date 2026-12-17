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
  | { kind: "error" };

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
    } catch {
      return { kind: "error" };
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
