import assert from "node:assert/strict";
import test from "node:test";
import {
  buildWorkspaceRootLabels,
  collectUncoveredConversationPathSignature,
  formatWorkspaceDisplayPath,
  groupConversationsByWorkspace,
  legacyWorkspaceId,
  matchConversationWorkspace,
  mergeMultiRootFileCandidates,
  normalizeWorkspace,
  removeWorkspaceDirLocal,
  resolveWorkspaceTargetPath,
  setWorkspacePrimaryLocal,
  workspacesFromLegacyProjects,
} from "./workspaces.ts";
import { createFileCandidateService } from "./fileCandidates.ts";
import { createWorkspaceSearchRequests, workspaceMultiRootReplaceSnapshots } from "./workspaceSearch.ts";

test("normalizes workspaces, deduplicates paths, promotes primaryPath first, and migrates legacy projects", () => {
  const ws = normalizeWorkspace({
    id: "ws-1",
    name: "",
    primaryPath: "/code/api/",
    paths: ["/code/web/", "/code/api", "/code/web", ""],
  });
  assert.deepEqual(ws, {
    id: "ws-1",
    name: "api",
    primaryPath: "/code/api",
    paths: ["/code/api", "/code/web"],
  });

  // Windows path case-insensitive deduplication
  const winWs = normalizeWorkspace({
    id: "ws-win",
    paths: ["D:\\Code\\App\\", "d:/code/app", "D:\\Code\\Api\\"],
  });
  assert.deepEqual(winWs, {
    id: "ws-win",
    name: "App",
    primaryPath: "D:\\Code\\App",
    paths: ["D:\\Code\\App", "D:\\Code\\Api"],
  });

  // Legacy single-directory projects migrate with stable deterministic IDs
  const migrated = workspacesFromLegacyProjects(["/home/dev/web/", "/home/dev/web", "/home/dev/api"]);
  assert.equal(migrated.length, 2);
  assert.equal(migrated[0].id, legacyWorkspaceId("/home/dev/web"));
  assert.equal(migrated[0].name, "web");
  assert.equal(migrated[0].primaryPath, "/home/dev/web");
  assert.deepEqual(migrated[0].paths, ["/home/dev/web"]);
  assert.equal(migrated[1].primaryPath, "/home/dev/api");
});

test("primary switching and directory removal promote next directory and never allow zero directories", () => {
  let ws = normalizeWorkspace({
    id: "ws-full",
    paths: ["/code/frontend", "/code/backend", "/code/shared"],
  });
  assert.equal(ws.primaryPath, "/code/frontend");
  assert.equal(ws.name, "frontend");

  // Switch primary directory moves it to index 0
  ws = setWorkspacePrimaryLocal(ws, "/code/backend");
  assert.equal(ws.primaryPath, "/code/backend");
  assert.deepEqual(ws.paths, ["/code/backend", "/code/frontend", "/code/shared"]);

  // Removing primary promotes next directory
  ws = removeWorkspaceDirLocal(ws, "/code/backend");
  assert.equal(ws.primaryPath, "/code/frontend");
  assert.deepEqual(ws.paths, ["/code/frontend", "/code/shared"]);

  // Removing non-primary preserves primary
  ws = removeWorkspaceDirLocal(ws, "/code/shared");
  assert.deepEqual(ws.paths, ["/code/frontend"]);

  // Removing the final remaining directory is refused
  assert.throws(() => removeWorkspaceDirLocal(ws, "/code/frontend"), /at least one directory/i);

  // Removing default-named primary updates default name to new primary's basename
  let autoNamed = normalizeWorkspace({
    id: "ws-auto",
    paths: ["/code/web", "/code/api"],
  });
  autoNamed = removeWorkspaceDirLocal(autoNamed, "/code/web");
  assert.equal(autoNamed.primaryPath, "/code/api");
  assert.equal(autoNamed.name, "api");

  // Custom workspace name is preserved when primary changes via removal
  let customNamed = normalizeWorkspace({
    id: "ws-custom",
    name: "Platform",
    paths: ["/code/web", "/code/api"],
  });
  customNamed = removeWorkspaceDirLocal(customNamed, "/code/web");
  assert.equal(customNamed.primaryPath, "/code/api");
  assert.equal(customNamed.name, "Platform");
});

test("conversation grouping prioritizes multi-dir workspaces covering all matched dirs without duplication", () => {
  const wsWeb = normalizeWorkspace({ id: "ws-web", paths: ["/code/web"] });
  const wsApi = normalizeWorkspace({ id: "ws-api", paths: ["/code/api"] });
  const wsFull = normalizeWorkspace({
    id: "ws-full",
    name: "Fullstack",
    paths: ["/code/web", "/code/api"],
  });
  const wsAll = normalizeWorkspace({
    id: "ws-all",
    name: "All",
    paths: ["/code/web", "/code/api", "/code/docs"],
  });
  const workspaces = [wsWeb, wsApi, wsFull, wsAll];

  const conversations = [
    { cascadeId: "c-multi", workspacePaths: ["/code/web", "/code/api"], archived: false },
    { cascadeId: "c-three", workspacePaths: ["/code/web", "/code/api", "/code/docs"], archived: false },
    { cascadeId: "c-single-api", workspacePaths: ["/code/api"], archived: false },
    { cascadeId: "c-unmapped", workspacePaths: ["/code/other"], archived: false },
    { cascadeId: "c-archived", workspacePaths: ["/code/web"], archived: true },
  ];

  const { byWorkspaceId, unmapped } = groupConversationsByWorkspace(workspaces, conversations);
  assert.deepEqual(byWorkspaceId.get("ws-full").map((c) => c.cascadeId), ["c-multi"]);
  assert.deepEqual(byWorkspaceId.get("ws-all").map((c) => c.cascadeId), ["c-three"]);
  assert.deepEqual(byWorkspaceId.get("ws-api").map((c) => c.cascadeId), ["c-single-api"]);
  assert.deepEqual(byWorkspaceId.get("ws-web").map((c) => c.cascadeId), []);
  assert.deepEqual(unmapped.map((c) => c.cascadeId), ["c-unmapped"]);

  // Verify every active mapped conversation appears in AT MOST ONE workspace
  const totalMapped = [...byWorkspaceId.values()].reduce((sum, list) => sum + list.length, 0);
  assert.equal(totalMapped, 3);

  // When standalone single-dir project does not exist, single-dir conv attaches to multi-dir workspace
  const matched = matchConversationWorkspace([wsFull], ["/code/api"]);
  assert.equal(matched?.id, "ws-full");
});

test("multi-root label disambiguation and path/citation resolution work across all attached roots", () => {
  const roots = ["/code/services/api", "/code/clients/api", "/code/docs"];
  assert.deepEqual(buildWorkspaceRootLabels(roots), ["services/api", "clients/api", "docs"]);

  // Absolute path resolves to the exact matching root
  assert.deepEqual(resolveWorkspaceTargetPath(roots, "/code/clients/api/src/index.ts"), {
    rootPath: "/code/clients/api",
    relativePath: "src/index.ts",
    rootLabel: "clients/api",
  });

  // file:// URI resolves cleanly
  assert.deepEqual(resolveWorkspaceTargetPath(roots, "file:///code/docs/guide.md"), {
    rootPath: "/code/docs",
    relativePath: "guide.md",
    rootLabel: "docs",
  });

  // Unambiguous `<rootLabel>/<relPath>` citation resolves to the exact root
  assert.deepEqual(resolveWorkspaceTargetPath(roots, "clients/api/src/index.ts"), {
    rootPath: "/code/clients/api",
    relativePath: "src/index.ts",
    rootLabel: "clients/api",
  });

  // Display formatting adds root label when multi-root and omits it when single-root
  assert.equal(formatWorkspaceDisplayPath(roots, "/code/docs/README.md"), "docs/README.md");
  assert.equal(formatWorkspaceDisplayPath(["/code/docs"], "/code/docs/README.md"), "README.md");
});

test("multi-root file candidate merging preserves unambiguous labels, supports root drilldown, and isolates cache scopes", async () => {
  const merged = mergeMultiRootFileCandidates(
    [
      {
        rootPath: "/code/web",
        items: [
          { path: "package.json", directory: false },
          { path: "src/App.tsx", directory: false },
        ],
      },
      {
        rootPath: "/code/api",
        items: [
          { path: "package.json", directory: false },
          { path: "src/server.ts", directory: false },
        ],
      },
    ],
    "package.json",
  );
  assert.deepEqual(
    merged.map((c) => ({ path: c.path, rootPath: c.rootPath, rootLabel: c.rootLabel, relativePath: c.relativePath })),
    [
      { path: "web/package.json", rootPath: "/code/web", rootLabel: "web", relativePath: "package.json" },
      { path: "api/package.json", rootPath: "/code/api", rootLabel: "api", relativePath: "package.json" },
    ],
  );

  // Prefix drilldown `<rootLabel>/...` restricts results to that root
  const drilled = mergeMultiRootFileCandidates(
    [
      { rootPath: "/code/web", items: [{ path: "src/App.tsx", directory: false }] },
      { rootPath: "/code/api", items: [{ path: "src/server.ts", directory: false }] },
    ],
    "api/src/",
  );
  assert.deepEqual(drilled.map((c) => c.path), ["api/src/server.ts"]);

  // Multi-root FileCandidateService keeps single-root and multi-root scopes isolated
  const calls = [];
  const service = createFileCandidateService(async (req) => {
    calls.push(req);
    return [{ path: req.roots ? `${req.roots.length}:hit` : "1:hit", directory: false }];
  });
  const singleRes = await service.load({ host: "local", project: "/code/web", query: "a" });
  const multiRes = await service.load({
    host: "local",
    project: "/code/web",
    roots: ["/code/web", "/code/api"],
    query: "a",
  });
  assert.equal(calls.length, 2);
  assert.equal(singleRes[0].path, "1:hit");
  assert.equal(multiRes[0].path, "2:hit");
});

test("multi-root workspace replace snapshots group distinct file paths per root", () => {
  const requests = createWorkspaceSearchRequests();
  const submitted = {
    scope: { host: "local", project: "/code/web", roots: ["/code/web", "/code/api"] },
    connected: true,
    query: "TODO",
    caseSensitive: true,
    isRegex: false,
  };
  const result = {
    submitted,
    matches: [
      { path: "src/index.ts", rootPath: "/code/web" },
      { path: "src/index.ts", rootPath: "/code/web" },
      { path: "src/index.ts", rootPath: "/code/api" },
    ],
    isCurrent: requests.start(submitted),
  };
  const snapshots = workspaceMultiRootReplaceSnapshots(result, submitted, "DONE");
  assert.deepEqual(snapshots, [
    {
      host: "local",
      project: "/code/web",
      query: "TODO",
      caseSensitive: true,
      replacement: "DONE",
      paths: ["src/index.ts"],
    },
    {
      host: "local",
      project: "/code/api",
      query: "TODO",
      caseSensitive: true,
      replacement: "DONE",
      paths: ["src/index.ts"],
    },
  ]);

  // Targeting a single file in a specific root only produces a snapshot for that root
  const singleTarget = workspaceMultiRootReplaceSnapshots(result, submitted, "DONE", {
    path: "src/index.ts",
    rootPath: "/code/api",
  });
  assert.equal(singleTarget.length, 1);
  assert.equal(singleTarget[0].project, "/code/api");
});

test("collectUncoveredConversationPathSignature detects uncovered paths, ignores hidden/archived, and stays deterministic", () => {
  const convs = [
    { workspacePaths: ["/programs/one-host-pilot/"], archived: false },
    { workspacePaths: ["/programs/other-repo", "/programs/one-host-pilot"], archived: false },
    { workspacePaths: ["/programs/archived-only"], archived: true },
  ];

  // Empty workspaces -> surfaces both non-archived uncovered paths in sorted normalized order
  const sigInitial = collectUncoveredConversationPathSignature([], convs);
  assert.equal(sigInitial, "/programs/one-host-pilot\n/programs/other-repo");

  // Reordered conversations and trailing slashes yield identical signature
  const sigReordered = collectUncoveredConversationPathSignature(
    [],
    [
      { workspacePaths: ["/programs/other-repo/"], archived: false },
      { workspacePaths: ["/programs/one-host-pilot"], archived: false },
    ],
  );
  assert.equal(sigReordered, sigInitial);

  // Hidden project path is excluded so silent sync will not re-trigger forever
  assert.equal(
    collectUncoveredConversationPathSignature([], convs, ["/programs/other-repo/"]),
    "/programs/one-host-pilot",
  );

  // Multi-dir workspace covering both paths clears the signature
  const multiWs = normalizeWorkspace({
    id: "ws-multi",
    paths: ["/programs/one-host-pilot", "/programs/other-repo"],
  });
  assert.equal(collectUncoveredConversationPathSignature([multiWs], convs), "");

  // Windows path case & separator normalization
  const winWs = normalizeWorkspace({ id: "ws-win", paths: ["D:\\Code\\App"] });
  assert.equal(
    collectUncoveredConversationPathSignature(
      [winWs],
      [{ workspacePaths: ["d:/code/app/"], archived: false }],
    ),
    "",
  );
  assert.equal(
    collectUncoveredConversationPathSignature(
      [winWs],
      [{ workspacePaths: ["D:\\Code\\NewRepo\\"], archived: false }],
      ["d:/code/newrepo"],
    ),
    "",
  );
});
