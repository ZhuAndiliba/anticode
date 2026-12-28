import type {
  DataDirMode,
  InstalledLsVersion,
  LsReleaseItem,
  LsStatus,
  OfficialLsCandidate,
  Phase,
} from "../types";

export type OfficialCandidateMatchInput = Pick<
  OfficialLsCandidate,
  "matchedVersion" | "sizeBytes" | "alreadyImported"
>;

export type UnifiedLsVersionRow = {
  version: string;
  displayName: string;
  activateTarget: string | null;
  isRecommended: boolean;
  isVerified: boolean;
  isNewerThanTested: boolean;
  isActive: boolean;
  isInstalled: boolean;
  source: InstalledLsVersion["source"] | null;
  sizeBytes: number | null;
  path: string | null;
  executionId: string | null;
  release: LsReleaseItem | null;
  installedItem: InstalledLsVersion | null;
};

export type UnifiedLsVersionsResult = {
  primaryRows: UnifiedLsVersionRow[];
  moreRows: UnifiedLsVersionRow[];
  maxTestedVersion: string;
  recommendedRelease: LsReleaseItem | null;
  activeVersion: string | null;
  activeSource: InstalledLsVersion["source"] | null;
  hasReadyLs: boolean;
  canUpgradeToRecommended: boolean;
  unimportedCandidates: OfficialLsCandidate[];
};

const SEMVER_START_RE = /^\d/;

export function formatLsVersion(version: string): string {
  if (version === "custom") return "自定义路径";
  return SEMVER_START_RE.test(version) ? `v${version}` : version;
}

export function compareSemverDesc(a: string, b: string): number {
  const pa = a
    .replace(/^v/i, "")
    .split(".")
    .map((s) => Number.parseInt(s, 10) || 0);
  const pb = b
    .replace(/^v/i, "")
    .split(".")
    .map((s) => Number.parseInt(s, 10) || 0);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const diff = (pb[i] ?? 0) - (pa[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return b.localeCompare(a);
}

export function resolveImportedMatchedVersion(
  item: InstalledLsVersion,
  candidates: readonly OfficialCandidateMatchInput[],
): string | null {
  if (SEMVER_START_RE.test(item.version)) return item.version;
  if (!item.version.startsWith("imported-")) return null;
  const importedCands = candidates.filter(
    (c) => Boolean(c.alreadyImported) && Boolean(c.matchedVersion),
  );
  const exactSize = importedCands.find((c) => c.sizeBytes === item.sizeBytes);
  if (exactSize?.matchedVersion) return exactSize.matchedVersion;
  if (importedCands.length === 1 && importedCands[0].matchedVersion) {
    return importedCands[0].matchedVersion;
  }
  return null;
}

export function formatInstalledDisplayName(
  item: InstalledLsVersion,
  candidates: readonly OfficialCandidateMatchInput[],
): string {
  const matched = resolveImportedMatchedVersion(item, candidates);
  if (matched) return formatLsVersion(matched);
  return formatLsVersion(item.version);
}

export function lsSourceLabel(source: InstalledLsVersion["source"]): string {
  switch (source) {
    case "managed":
      return "在线下载";
    case "imported":
      return "官方副本";
    case "custom":
      return "自定义";
  }
}

function pickPreferredInstalledItem(
  current: InstalledLsVersion,
  candidate: InstalledLsVersion,
  semanticVersion: string,
): InstalledLsVersion {
  if (candidate.active && !current.active) return candidate;
  if (current.active && !candidate.active) return current;
  const candidateExact = candidate.version === semanticVersion;
  const currentExact = current.version === semanticVersion;
  if (candidateExact && !currentExact) return candidate;
  if (currentExact && !candidateExact) return current;
  return current;
}

function comparePrimaryRows(a: UnifiedLsVersionRow, b: UnifiedLsVersionRow): number {
  const aSemver = SEMVER_START_RE.test(a.version);
  const bSemver = SEMVER_START_RE.test(b.version);
  if (aSemver && bSemver) {
    return compareSemverDesc(a.version, b.version);
  }
  if (aSemver !== bSemver) {
    return aSemver ? -1 : 1;
  }
  if (a.isActive !== b.isActive) {
    return a.isActive ? -1 : 1;
  }
  return a.version.localeCompare(b.version);
}

export function buildUnifiedLsVersions(
  status: LsStatus | undefined,
  extraOfficialReleases: readonly LsReleaseItem[] = [],
): UnifiedLsVersionsResult {
  const releaseMap = new Map<string, LsReleaseItem>();
  for (const item of status?.verifiedReleases ?? []) {
    releaseMap.set(item.version, item);
  }
  for (const item of extraOfficialReleases) {
    if (!releaseMap.has(item.version)) {
      releaseMap.set(item.version, item);
    }
  }

  const allReleases = Array.from(releaseMap.values());
  const verifiedReleases = allReleases
    .filter((r) => r.verified)
    .sort((a, b) => compareSemverDesc(a.version, b.version));
  const maxTestedVersion = verifiedReleases[0]?.version ?? "";
  const recommendedRelease =
    verifiedReleases.find((r) => r.recommended) ?? verifiedReleases[0] ?? null;

  const candidates = status?.officialCandidates ?? [];
  const unimportedCandidates = candidates.filter((c) => !c.alreadyImported);
  const allInstalled = status?.installed ?? [];
  const hasCustomPath = Boolean(status?.customPath && status.customPath.trim().length > 0);

  const activeInstalledItem =
    allInstalled.find((i) => i.active) ??
    (status?.activeVersion
      ? allInstalled.find((i) => i.version === status.activeVersion)
      : undefined) ??
    null;

  const hasReadyLs = Boolean(status && (hasCustomPath || activeInstalledItem));
  const activeSource: InstalledLsVersion["source"] | null = hasCustomPath
    ? "custom"
    : activeInstalledItem?.source ?? null;
  const activeVersion: string | null = hasCustomPath
    ? "custom"
    : activeInstalledItem
      ? resolveImportedMatchedVersion(activeInstalledItem, candidates) ??
        activeInstalledItem.version
      : status?.activeVersion ?? null;

  const canUpgradeToRecommended = Boolean(
    status &&
      status.supported &&
      !hasCustomPath &&
      hasReadyLs &&
      recommendedRelease &&
      activeVersion &&
      SEMVER_START_RE.test(activeVersion) &&
      compareSemverDesc(activeVersion, recommendedRelease.version) > 0,
  );

  // Map each non-custom installed binary to its canonical semantic version key (deduped)
  const installedBySemanticVersion = new Map<string, InstalledLsVersion>();
  for (const item of allInstalled) {
    if (item.source === "custom" || item.version === "custom") continue;
    const semanticVersion = resolveImportedMatchedVersion(item, candidates) ?? item.version;
    const existing = installedBySemanticVersion.get(semanticVersion);
    if (!existing) {
      installedBySemanticVersion.set(semanticVersion, item);
    } else {
      installedBySemanticVersion.set(
        semanticVersion,
        pickPreferredInstalledItem(existing, item, semanticVersion),
      );
    }
  }

  const isRowActive = (installedItem: InstalledLsVersion | null): boolean => {
    if (hasCustomPath || !installedItem) return false;
    return Boolean(
      installedItem.active ||
        (activeInstalledItem && activeInstalledItem.version === installedItem.version),
    );
  };

  const isNewerThanMaxTested = (version: string): boolean =>
    Boolean(
      maxTestedVersion &&
        SEMVER_START_RE.test(version) &&
        compareSemverDesc(version, maxTestedVersion) < 0,
    );

  const primaryMap = new Map<string, UnifiedLsVersionRow>();

  // 1. Add all verified releases (merged with any matching installed binary)
  for (const release of verifiedReleases) {
    const installedItem = installedBySemanticVersion.get(release.version) ?? null;
    primaryMap.set(release.version, {
      version: release.version,
      displayName: formatLsVersion(release.version),
      activateTarget: installedItem ? installedItem.version : null,
      isRecommended: Boolean(
        recommendedRelease && release.version === recommendedRelease.version,
      ),
      isVerified: true,
      isNewerThanTested: false,
      isActive: isRowActive(installedItem),
      isInstalled: Boolean(installedItem),
      source: installedItem ? installedItem.source : null,
      sizeBytes: installedItem ? installedItem.sizeBytes : null,
      path: installedItem ? installedItem.path : null,
      executionId: release.executionId || null,
      release,
      installedItem,
    });
  }

  // 2. Add remaining non-custom installed versions (unknown hashes, legacy, or installed experimental)
  for (const [semanticVersion, installedItem] of installedBySemanticVersion.entries()) {
    if (primaryMap.has(semanticVersion)) continue;
    const release = releaseMap.get(semanticVersion) ?? null;
    primaryMap.set(semanticVersion, {
      version: semanticVersion,
      displayName: formatLsVersion(semanticVersion),
      activateTarget: installedItem.version,
      isRecommended: false,
      isVerified: Boolean(release?.verified),
      isNewerThanTested: isNewerThanMaxTested(semanticVersion),
      isActive: isRowActive(installedItem),
      isInstalled: true,
      source: installedItem.source,
      sizeBytes: installedItem.sizeBytes,
      path: installedItem.path,
      executionId: release?.executionId || null,
      release,
      installedItem,
    });
  }

  const primaryRows = Array.from(primaryMap.values()).sort(comparePrimaryRows);

  // 3. Remaining uninstalled official releases (newer untested & older legacy)
  const moreRows: UnifiedLsVersionRow[] = allReleases
    .filter((rel) => !primaryMap.has(rel.version))
    .sort((a, b) => compareSemverDesc(a.version, b.version))
    .map((release) => ({
      version: release.version,
      displayName: formatLsVersion(release.version),
      activateTarget: null,
      isRecommended: false,
      isVerified: false,
      isNewerThanTested: isNewerThanMaxTested(release.version),
      isActive: false,
      isInstalled: false,
      source: null,
      sizeBytes: null,
      path: null,
      executionId: release.executionId || null,
      release,
      installedItem: null,
    }));

  return {
    primaryRows,
    moreRows,
    maxTestedVersion,
    recommendedRelease,
    activeVersion,
    activeSource,
    hasReadyLs,
    canUpgradeToRecommended,
    unimportedCandidates,
  };
}

export function needsLocalLsSetup(status: LsStatus | undefined): boolean {
  if (!status) return false;
  if (status.customPath && status.customPath.trim().length > 0) return false;
  return status.installed.length === 0;
}

export function isDataDirModePendingReconnect(
  sessionPhase: Phase | undefined,
  runningMode: DataDirMode | undefined,
  configuredMode: DataDirMode,
  runningAppDataDir?: string,
  configuredAppDataDir?: string,
): boolean {
  if (!sessionPhase || sessionPhase === "offline") return false;
  if (!runningMode) return false;
  if (runningMode !== configuredMode) return true;
  if (runningAppDataDir && configuredAppDataDir && runningAppDataDir !== configuredAppDataDir) {
    return true;
  }
  return false;
}

export function isLocalLsMissingError(err: unknown): boolean {
  const text =
    typeof err === "string"
      ? err
      : err instanceof Error
        ? err.message
        : err == null
          ? ""
          : String(err);
  const lower = text.toLowerCase();
  return (
    lower.includes("is not installed locally") ||
    lower.includes("not installed locally") ||
    lower.includes("is not installed on this target")
  );
}
