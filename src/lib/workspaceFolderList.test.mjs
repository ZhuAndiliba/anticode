import assert from "node:assert/strict";
import test from "node:test";
import { createNativeDialog } from "./nativeDialog.ts";
import {
  appendWorkspacePaths,
  buildExistingProjectOptions,
  hasWorkspacePath,
  removeWorkspacePathItem,
  resolvePrimaryPath,
  suggestWorkspaceName,
  toggleWorkspacePath,
} from "./workspaces.ts";

test("buildExistingProjectOptions filters multi-folder workspaces, deduplicates paths, and disambiguates duplicate names", () => {
  const options = buildExistingProjectOptions(
    [
      { id: "ws-1", name: "app", primaryPath: "/work/a/app/", paths: ["/work/a/app/"] },
      { id: "ws-dup-path", name: "app-dup", primaryPath: "/work/a/app", paths: ["/work/a/app"] },
      { id: "ws-2", name: "app", primaryPath: "/work/b/app", paths: ["/work/b/app"] },
      { id: "ws-3", name: "docs", primaryPath: "/work/docs", paths: ["/work/docs"] },
      {
        id: "ws-multi",
        name: "combo",
        primaryPath: "/work/a/app",
        paths: ["/work/a/app", "/work/docs"],
      },
      { id: "ws-current", name: "self", primaryPath: "/work/self", paths: ["/work/self"] },
    ],
    "ws-current",
  );

  assert.deepEqual(options, [
    { path: "/work/a/app", name: "app", label: "app — /work/a/app", duplicateName: true },
    { path: "/work/b/app", name: "app", label: "app — /work/b/app", duplicateName: true },
    { path: "/work/docs", name: "docs", label: "docs", duplicateName: false },
  ]);
});

test("appendWorkspacePaths, toggleWorkspacePath, and removeWorkspacePathItem maintain deduplication and primary fallback", () => {
  const appended = appendWorkspacePaths(["/code/web/"], ["/code/web", "/code/api/", "  ", "/code/shared"]);
  assert.deepEqual(appended, ["/code/web", "/code/api", "/code/shared"]);
  assert.equal(hasWorkspacePath(appended, "/code/API".toLowerCase()), true);
  assert.equal(resolvePrimaryPath(appended, "/code/api"), "/code/api");

  // Toggle existing primary off promotes the next path
  const toggledOff = toggleWorkspacePath(appended, "/code/web", "/code/web/");
  assert.equal(toggledOff.added, false);
  assert.deepEqual(toggledOff.paths, ["/code/api", "/code/shared"]);
  assert.equal(toggledOff.primaryPath, "/code/api");

  // Toggle new path on appends and preserves existing primary
  const toggledOn = toggleWorkspacePath(toggledOff.paths, toggledOff.primaryPath, "/code/mobile/");
  assert.equal(toggledOn.added, true);
  assert.deepEqual(toggledOn.paths, ["/code/api", "/code/shared", "/code/mobile"]);
  assert.equal(toggledOn.primaryPath, "/code/api");

  // Removing non-primary preserves primary; removing all yields empty primary
  const afterRemove = removeWorkspacePathItem(toggledOn.paths, toggledOn.primaryPath, "/code/shared");
  assert.deepEqual(afterRemove.paths, ["/code/api", "/code/mobile"]);
  assert.equal(afterRemove.primaryPath, "/code/api");

  const emptyState = removeWorkspacePathItem(["/code/only"], "/code/only", "/code/only");
  assert.deepEqual(emptyState, { paths: [], primaryPath: "" });
});

test("suggestWorkspaceName orders primary first and limits preview to 3 folder basenames", () => {
  assert.equal(suggestWorkspaceName([], "", "我的工作区"), "我的工作区");
  assert.equal(suggestWorkspaceName(["/code/web"]), "web");
  assert.equal(
    suggestWorkspaceName(["/code/web", "/code/api", "/code/shared", "/code/infra"], "/code/api"),
    "api, web, shared",
  );
});

test("createNativeDialog.pickLocalDirectories returns multiple selected directories and handles single string or cancel", async () => {
  const calls = [];
  const dialog = createNativeDialog({
    isAvailable: () => true,
    getHomeDir: async () => "/Users/tester",
    openDialog: async (options) => {
      calls.push(options);
      if (calls.length === 1) return ["/Users/tester/a", "", "/Users/tester/b"];
      if (calls.length === 2) return "/Users/tester/single";
      return null;
    },
  });

  const multi = await dialog.pickLocalDirectories({ title: "选择目录", defaultPath: "~/code" });
  assert.deepEqual(multi, ["/Users/tester/a", "/Users/tester/b"]);
  assert.deepEqual(calls[0], {
    directory: true,
    multiple: true,
    title: "选择目录",
    defaultPath: "/Users/tester/code",
  });

  assert.deepEqual(await dialog.pickLocalDirectories(), ["/Users/tester/single"]);
  assert.deepEqual(await dialog.pickLocalDirectories(), []);
});
