import assert from "node:assert/strict";
import test from "node:test";
import {
  buildDirCacheKey,
  buildRemoteBreadcrumbs,
  classifyRemoteBrowseError,
  filterAndSortDirEntries,
  getRemoteParentPath,
  isRemotePathSelected,
  joinRemotePath,
  moveListFocusIndex,
  normalizeRemotePath,
  remotePathBasename,
  remotePathComparisonKey,
  removeSelectedRemotePath,
  resolveInitialBrowsePath,
  toggleSelectedRemotePath,
} from "./remoteDirPicker.ts";

test("normalizeRemotePath handles POSIX, tilde, Windows drive, and UNC paths", () => {
  assert.equal(normalizeRemotePath("  "), "");
  assert.equal(normalizeRemotePath("/"), "/");
  assert.equal(normalizeRemotePath("///"), "/");
  assert.equal(normalizeRemotePath("/home/alice//projects/app/"), "/home/alice/projects/app");
  assert.equal(normalizeRemotePath("~"), "~");
  assert.equal(normalizeRemotePath("~/"), "~");
  assert.equal(normalizeRemotePath("~/code//demo/"), "~/code/demo");
  assert.equal(normalizeRemotePath("c:"), "C:\\");
  assert.equal(normalizeRemotePath("d:/code//app/"), "D:\\code\\app");
  assert.equal(normalizeRemotePath("\\\\?\\C:\\Users\\dev\\"), "C:\\Users\\dev");
  assert.equal(normalizeRemotePath("\\\\wsl.localhost\\Ubuntu\\home\\me\\"), "\\\\wsl.localhost\\Ubuntu\\home\\me");
});

test("joinRemotePath and getRemoteParentPath cover POSIX, tilde, Windows drive, and UNC roots", () => {
  assert.equal(joinRemotePath("/", "opt"), "/opt");
  assert.equal(joinRemotePath("/home/alice/", "my project"), "/home/alice/my project");
  assert.equal(joinRemotePath("/home/alice", "/中文目录/"), "/home/alice/中文目录");
  assert.equal(joinRemotePath("C:\\", "code"), "C:\\code");
  assert.equal(joinRemotePath("C:\\code\\", "web"), "C:\\code\\web");
  assert.equal(joinRemotePath("\\\\server\\share", "repo"), "\\\\server\\share\\repo");

  assert.equal(getRemoteParentPath("/"), null);
  assert.equal(getRemoteParentPath("/home"), "/");
  assert.equal(getRemoteParentPath("/home/alice/projects/"), "/home/alice");
  assert.equal(getRemoteParentPath("~"), null);
  assert.equal(getRemoteParentPath("~/projects"), "~");
  assert.equal(getRemoteParentPath("~/projects/app"), "~/projects");
  assert.equal(getRemoteParentPath("C:\\"), null);
  assert.equal(getRemoteParentPath("C:\\code"), "C:\\");
  assert.equal(getRemoteParentPath("C:\\code\\app"), "C:\\code");
  assert.equal(getRemoteParentPath("\\\\server\\share"), null);
  assert.equal(getRemoteParentPath("\\\\server\\share\\sub"), "\\\\server\\share");
});

test("buildRemoteBreadcrumbs produces clickable segments with root and home flags", () => {
  assert.deepEqual(buildRemoteBreadcrumbs("/home/alice/projects/api", "/home/alice"), [
    { label: "/", path: "/", isRoot: true, isHome: false },
    { label: "home", path: "/home", isHome: false },
    { label: "alice", path: "/home/alice", isHome: true },
    { label: "projects", path: "/home/alice/projects", isHome: false },
    { label: "api", path: "/home/alice/projects/api", isHome: false },
  ]);

  assert.deepEqual(buildRemoteBreadcrumbs("/", "/home/alice"), [
    { label: "/", path: "/", isRoot: true, isHome: false },
  ]);

  assert.deepEqual(buildRemoteBreadcrumbs("D:\\work\\repo", "d:/work"), [
    { label: "D:\\", path: "D:\\", isRoot: true, isHome: false },
    { label: "work", path: "D:\\work", isHome: true },
    { label: "repo", path: "D:\\work\\repo", isHome: false },
  ]);

  assert.equal(remotePathBasename("/"), "/");
  assert.equal(remotePathBasename("/home/alice/my repo/"), "my repo");
  assert.equal(remotePathBasename("C:\\"), "C:\\");
});

test("filterAndSortDirEntries filters hidden directories and ranks exact/prefix/substring matches", () => {
  const sample = [
    { name: ".config", path: "/home/a/.config", isSymlink: false, isHidden: true, readable: true },
    { name: "zeta", path: "/home/a/zeta", isSymlink: false, isHidden: false, readable: true },
    { name: "App", path: "/home/a/App", isSymlink: false, isHidden: false, readable: true },
    { name: "my-app", path: "/home/a/my-app", isSymlink: true, isHidden: false, readable: true },
    { name: "app-core", path: "/home/a/app-core", isSymlink: false, isHidden: false, readable: true },
    { name: ".app-cache", path: "/home/a/.app-cache", isSymlink: false, isHidden: true, readable: true },
  ];

  // Hidden off, no query: non-hidden case-insensitive sort
  assert.deepEqual(
    filterAndSortDirEntries(sample, "", false).map((e) => e.name),
    ["App", "app-core", "my-app", "zeta"],
  );

  // Hidden on, no query: non-hidden first, then hidden sorted
  assert.deepEqual(
    filterAndSortDirEntries(sample, "", true).map((e) => e.name),
    ["App", "app-core", "my-app", "zeta", ".app-cache", ".config"],
  );

  // With query: exact > prefix > substring, non-hidden before hidden within same rank
  assert.deepEqual(
    filterAndSortDirEntries(sample, "app", true).map((e) => e.name),
    ["App", "app-core", "my-app", ".app-cache"],
  );
});

test("resolveInitialBrowsePath prioritizes manual input then primary parent then home", () => {
  assert.equal(
    resolveInitialBrowsePath("/opt/services/", "/home/me/app", "ssh"),
    "/opt/services",
  );
  assert.equal(
    resolveInitialBrowsePath("~/work", "/home/me/app", "ssh"),
    "~/work",
  );
  assert.equal(
    resolveInitialBrowsePath("relative/bad", "/home/me/projects/app", "ssh"),
    "/home/me/projects",
  );
  assert.equal(
    resolveInitialBrowsePath("", "/", "ssh"),
    "/",
  );
  assert.equal(
    resolveInitialBrowsePath("", "", "wsl"),
    undefined,
  );
  assert.equal(
    resolveInitialBrowsePath("D:\\code\\demo", "", "ssh"),
    undefined,
  );
  assert.equal(
    resolveInitialBrowsePath("D:\\code\\demo\\", "", "local"),
    "D:\\code\\demo",
  );
  assert.equal(
    resolveInitialBrowsePath("", "D:\\code\\demo", "local"),
    "D:\\code",
  );
});

test("toggleSelectedRemotePath deduplicates across directories and respects existing workspace paths", () => {
  const existing = ["/home/alice/existing-app/"];

  // Existing workspace path cannot be re-added
  const blocked = toggleSelectedRemotePath([], existing, "/home/alice/existing-app");
  assert.equal(blocked.action, "ignored-existing");
  assert.deepEqual(blocked.paths, []);

  // Add first & second across different directories
  const step1 = toggleSelectedRemotePath([], existing, "/home/alice/repo-a/");
  assert.equal(step1.action, "added");
  assert.deepEqual(step1.paths, ["/home/alice/repo-a"]);

  const step2 = toggleSelectedRemotePath(step1.paths, existing, "/opt/repo-b");
  assert.equal(step2.action, "added");
  assert.deepEqual(step2.paths, ["/home/alice/repo-a", "/opt/repo-b"]);
  assert.equal(isRemotePathSelected(step2.paths, "/home/alice/repo-a/"), true);

  // Toggle existing selection removes it
  const step3 = toggleSelectedRemotePath(step2.paths, existing, "/home/alice/repo-a");
  assert.equal(step3.action, "removed");
  assert.deepEqual(step3.paths, ["/opt/repo-b"]);

  // Explicit removal
  assert.deepEqual(removeSelectedRemotePath(step2.paths, "/opt/repo-b/"), ["/home/alice/repo-a"]);

  // Case-insensitive match on Windows paths, case-sensitive on POSIX
  assert.equal(remotePathComparisonKey("D:\\Code\\App\\"), "d:/code/app");
  assert.notEqual(remotePathComparisonKey("/home/Alice"), remotePathComparisonKey("/home/alice"));
});

test("classifyRemoteBrowseError identifies structured prefixes, fallback text, timeout, and cancellation", () => {
  const notFound = classifyRemoteBrowseError("DIR_NOT_FOUND: 远端目录不存在：/no/such");
  assert.deepEqual(notFound, {
    kind: "notFound",
    message: "远端目录不存在：/no/such",
    cancelled: false,
    canFallbackHome: true,
  });

  const notDir = classifyRemoteBrowseError(new Error("DIR_NOT_A_DIRECTORY: 该路径不是目录：/etc/hosts"));
  assert.equal(notDir.kind, "notDir");
  assert.equal(notDir.message, "该路径不是目录：/etc/hosts");
  assert.equal(notDir.canFallbackHome, true);

  const denied = classifyRemoteBrowseError("DIR_PERMISSION_DENIED: 无权访问目录：/root");
  assert.equal(denied.kind, "permissionDenied");
  assert.equal(denied.message, "无权访问目录：/root");
  assert.equal(denied.canFallbackHome, true);

  const cancelledOtp = classifyRemoteBrowseError("已取消 SSH 交互式认证。");
  assert.equal(cancelledOtp.kind, "cancelled");
  assert.equal(cancelledOtp.cancelled, true);
  assert.equal(cancelledOtp.canFallbackHome, false);

  const cancelledHostKey = classifyRemoteBrowseError(new Error("已取消 SSH 主机指纹验证"));
  assert.equal(cancelledHostKey.kind, "cancelled");
  assert.equal(cancelledHostKey.cancelled, true);

  const timedOut = classifyRemoteBrowseError("Timed out running SSH command");
  assert.equal(timedOut.kind, "timeout");
  assert.equal(timedOut.canFallbackHome, false);

  const fallbackNotFound = classifyRemoteBrowseError("sh: cd: /nope: No such file or directory");
  assert.equal(fallbackNotFound.kind, "notFound");
  assert.equal(fallbackNotFound.canFallbackHome, true);
});

test("buildDirCacheKey and moveListFocusIndex maintain stable keys and bounds", () => {
  assert.equal(buildDirCacheKey("prod", "/home/me/", false), "prod::/home/me::0");
  assert.equal(buildDirCacheKey("prod", null, true), "prod::~::1");

  assert.equal(moveListFocusIndex(-1, 0, 1), -1);
  assert.equal(moveListFocusIndex(-1, 4, 1), 0);
  assert.equal(moveListFocusIndex(-1, 4, -1), 3);
  assert.equal(moveListFocusIndex(0, 4, -1), 0);
  assert.equal(moveListFocusIndex(2, 4, 1), 3);
  assert.equal(moveListFocusIndex(3, 4, 1), 3);
});
