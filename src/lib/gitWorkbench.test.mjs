import assert from "node:assert/strict";
import test from "node:test";
import {
  resolveDefaultGitSubTab,
  resolveGitWorkbenchBadgeCount,
  shouldAutoCollapseGitPanel,
} from "./gitWorkbench.ts";

test("resolveGitWorkbenchBadgeCount prefers git dirty count and falls back to session diffs", () => {
  assert.equal(resolveGitWorkbenchBadgeCount(5, 2), 5);
  assert.equal(resolveGitWorkbenchBadgeCount(0, 3), 3);
  assert.equal(resolveGitWorkbenchBadgeCount(0, 0), 0);
  assert.equal(resolveGitWorkbenchBadgeCount(-1, 2), 2);
});

test("resolveDefaultGitSubTab opens changes when session diffs exist and repo otherwise", () => {
  assert.equal(resolveDefaultGitSubTab(2, 5), "changes");
  assert.equal(resolveDefaultGitSubTab(0, 4), "repo");
  assert.equal(resolveDefaultGitSubTab(0, 0), "repo");
});

test("shouldAutoCollapseGitPanel only collapses empty new chat in agent changes view with clean repo", () => {
  assert.equal(
    shouldAutoCollapseGitPanel({
      workspaceMode: "agent",
      activeTab: "Git",
      gitSubTab: "changes",
      sessionDiffCount: 0,
      gitDirtyCount: 0,
      isEmptyNewChat: true,
    }),
    true,
  );
  // Never collapse when user is in repo sub-tab or repo has dirty files
  assert.equal(
    shouldAutoCollapseGitPanel({
      workspaceMode: "agent",
      activeTab: "Git",
      gitSubTab: "repo",
      sessionDiffCount: 0,
      gitDirtyCount: 0,
      isEmptyNewChat: true,
    }),
    false,
  );
  assert.equal(
    shouldAutoCollapseGitPanel({
      workspaceMode: "agent",
      activeTab: "Git",
      gitSubTab: "changes",
      sessionDiffCount: 0,
      gitDirtyCount: 3,
      isEmptyNewChat: true,
    }),
    false,
  );
  // Never collapse in IDE mode or when diffs exist
  assert.equal(
    shouldAutoCollapseGitPanel({
      workspaceMode: "ide",
      activeTab: "Git",
      gitSubTab: "changes",
      sessionDiffCount: 0,
      gitDirtyCount: 0,
      isEmptyNewChat: true,
    }),
    false,
  );
  assert.equal(
    shouldAutoCollapseGitPanel({
      workspaceMode: "agent",
      activeTab: "Git",
      gitSubTab: "changes",
      sessionDiffCount: 1,
      gitDirtyCount: 0,
      isEmptyNewChat: true,
    }),
    false,
  );
});
