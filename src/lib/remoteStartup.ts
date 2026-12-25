import type {
  RemoteStartupMode,
  RemoteWorkspaceStatus,
  SavedRemoteProfileView,
} from "../types";

export function normalizeRemoteStartupMode(raw?: string | null): RemoteStartupMode {
  const lowered = raw?.trim().toLowerCase();
  if (lowered === "last" || lowered === "local") return lowered;
  return "ask";
}

export function sortRemoteProfilesForPicker(
  profiles: readonly SavedRemoteProfileView[],
  lastTarget?: string | null,
  activeProfileId?: string | null,
): SavedRemoteProfileView[] {
  return [...profiles].sort((a, b) => {
    const aActive = activeProfileId && a.id === activeProfileId ? 1 : 0;
    const bActive = activeProfileId && b.id === activeProfileId ? 1 : 0;
    if (aActive !== bActive) return bActive - aActive;

    const aLast = lastTarget && a.id === lastTarget ? 1 : 0;
    const bLast = lastTarget && b.id === lastTarget ? 1 : 0;
    if (aLast !== bLast) return bLast - aLast;

    return (b.lastConnectedMs || 0) - (a.lastConnectedMs || 0);
  });
}

export type RemoteStartupAction =
  | { kind: "alreadyConnected" }
  | { kind: "local" }
  | { kind: "autoConnect"; profile: SavedRemoteProfileView }
  | {
      kind: "ask";
      profiles: SavedRemoteProfileView[];
      suggestedProfileId: string | null;
    };

/**
 * Pure startup gate decision:
 * - Already connected -> proceed directly into workspace.
 * - No saved remote profiles -> zero-friction local boot.
 * - `local` mode -> always boot local.
 * - `last` mode -> auto-connect matching last remote profile, or fall back to local if last was local/removed.
 * - `ask` mode (default) -> show environment picker before booting local LS.
 */
export function resolveRemoteStartupAction(
  status: RemoteWorkspaceStatus | null | undefined,
): RemoteStartupAction {
  if (!status) return { kind: "local" };
  if (status.clientSession?.connected) return { kind: "alreadyConnected" };

  const profiles = status.savedProfiles ?? [];
  if (profiles.length === 0) return { kind: "local" };

  const mode = normalizeRemoteStartupMode(status.startupMode);
  const lastTarget = status.lastTarget?.trim() || null;

  if (mode === "local") {
    return { kind: "local" };
  }

  if (mode === "last") {
    if (!lastTarget || lastTarget === "local") {
      return { kind: "local" };
    }
    const matched = profiles.find((p) => p.id === lastTarget);
    if (matched) {
      return { kind: "autoConnect", profile: matched };
    }
    return { kind: "local" };
  }

  const sorted = sortRemoteProfilesForPicker(profiles, lastTarget, null);
  const suggestedProfileId =
    lastTarget && lastTarget !== "local" && sorted.some((p) => p.id === lastTarget)
      ? lastTarget
      : null;

  return {
    kind: "ask",
    profiles: sorted,
    suggestedProfileId,
  };
}
