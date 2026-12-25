export type GitSubTab = "repo" | "changes";

/**
 * Resolves the combined badge count displayed on the unified top-level "Git" workbench tab.
 * Git dirty count already includes working-tree changes authored by the agent, so prefer it
 * when non-zero and fall back to session diff count (e.g. non-Git folders).
 */
export function resolveGitWorkbenchBadgeCount(
  gitDirtyCount: number,
  sessionDiffCount: number,
): number {
  const dirty = Math.max(0, Math.floor(gitDirtyCount));
  const diffs = Math.max(0, Math.floor(sessionDiffCount));
  return dirty > 0 ? dirty : diffs;
}

/**
 * Picks the initial sub-tab when opening the unified "Git" panel without an explicit user choice:
 * prefers "changes" when the current session has agent diffs to review, otherwise "repo".
 */
export function resolveDefaultGitSubTab(
  sessionDiffCount: number,
  gitDirtyCount: number,
): GitSubTab {
  if (sessionDiffCount > 0) return "changes";
  if (gitDirtyCount > 0) return "repo";
  return "repo";
}

/**
 * Determines whether an empty new conversation in Agent mode should auto-collapse
 * the unified Git inspector panel (never collapse if the user is browsing the Git repo
 * or if the Git workspace itself has dirty files).
 */
export function shouldAutoCollapseGitPanel(params: {
  workspaceMode: "agent" | "ide";
  activeTab: string;
  gitSubTab: GitSubTab;
  sessionDiffCount: number;
  gitDirtyCount: number;
  isEmptyNewChat: boolean;
}): boolean {
  if (params.workspaceMode !== "agent") return false;
  if (params.activeTab !== "Git") return false;
  if (params.gitSubTab !== "changes") return false;
  return params.isEmptyNewChat && params.sessionDiffCount === 0 && params.gitDirtyCount === 0;
}
