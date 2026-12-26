import test from "node:test";
import assert from "node:assert/strict";
import {
  applyLsPluginToggle,
  applyLsPluginUninstall,
  buildLsPluginUninstallConfirm,
  canToggleLsPlugin,
  canUninstallLsPlugin,
  formatLsPluginToggleNotice,
  formatLsPluginUninstallNotice,
  formatLsPluginVersion,
  isBuiltinLsPluginPath,
  isSafeLsPluginId,
  isUserLsPluginPath,
  matchesLsPluginSearch,
  resolveLsPluginId,
} from "./lsPlugins.ts";

function makePlugin(overrides = {}) {
  return {
    name: "Fast Tools",
    kind: "plugin",
    path: "/Users/alice/.gemini/config/plugins/fast-tools",
    description: "Quick helper plugin",
    enabled: true,
    ...overrides,
  };
}

test("resolveLsPluginId prefers explicit pluginId, then path basename (POSIX/Windows), then name", () => {
  assert.equal(
    resolveLsPluginId(
      makePlugin({
        pluginId: "explicit-id",
        path: "/Users/alice/.gemini/config/plugins/other-dir",
        name: "Fallback Name",
      }),
    ),
    "explicit-id",
  );

  // POSIX path with trailing slash
  assert.equal(
    resolveLsPluginId(
      makePlugin({
        pluginId: undefined,
        path: "/home/u/.gemini/config/plugins/agy-fast/",
        name: "Agy Fast",
      }),
    ),
    "agy-fast",
  );

  // Windows path with backslashes
  assert.equal(
    resolveLsPluginId(
      makePlugin({
        pluginId: "   ",
        path: "C:\\Users\\bob\\.gemini\\antigravity\\plugins\\win-plugin\\",
        name: "Win Plugin",
      }),
    ),
    "win-plugin",
  );

  // Preserves original directory name including .disabled suffix
  assert.equal(
    resolveLsPluginId(
      makePlugin({
        pluginId: undefined,
        path: "/Users/alice/.gemini/config/plugins/legacy-plugin.disabled",
        name: "Legacy Plugin",
      }),
    ),
    "legacy-plugin.disabled",
  );

  // Falls back to name when path has no usable segment
  assert.equal(
    resolveLsPluginId(
      makePlugin({
        pluginId: undefined,
        path: "",
        name: "Online Builtin",
      }),
    ),
    "Online Builtin",
  );

  assert.equal(
    resolveLsPluginId(
      makePlugin({
        pluginId: undefined,
        path: "C:\\",
        name: "Drive Fallback",
      }),
    ),
    "Drive Fallback",
  );
});

test("isSafeLsPluginId, isBuiltinLsPluginPath, and isUserLsPluginPath enforce backend-aligned security boundaries", () => {
  assert.equal(isSafeLsPluginId("agy-fast"), true);
  assert.equal(isSafeLsPluginId("plugin_v2.0"), true);
  assert.equal(isSafeLsPluginId("a".repeat(128)), true);
  assert.equal(isSafeLsPluginId("a".repeat(129)), false);
  assert.equal(isSafeLsPluginId(""), false);
  assert.equal(isSafeLsPluginId("   "), false);
  assert.equal(isSafeLsPluginId("."), false);
  assert.equal(isSafeLsPluginId(".."), false);
  assert.equal(isSafeLsPluginId(".hidden"), false);
  assert.equal(isSafeLsPluginId("a..b"), false);
  assert.equal(isSafeLsPluginId("a/b"), false);
  assert.equal(isSafeLsPluginId("a\\b"), false);
  assert.equal(isSafeLsPluginId("bad\nid"), false);
  assert.equal(isSafeLsPluginId("bad\x00id"), false);
  assert.equal(isSafeLsPluginId("bad\x1fid"), false);
  assert.equal(isSafeLsPluginId("bad\x7fid"), false);

  assert.equal(isBuiltinLsPluginPath("/Users/alice/.gemini/builtin/plugins/foo"), true);
  assert.equal(isBuiltinLsPluginPath("C:\\Users\\alice\\.gemini\\builtin\\plugins\\foo"), true);
  assert.equal(isBuiltinLsPluginPath("/opt/ls/builtin/plugins/core"), true);
  assert.equal(isBuiltinLsPluginPath("/Users/alice/.gemini/config/plugins/foo"), false);

  // Allowed: .gemini/config/plugins/<id> and .gemini/<dataDir>/plugins/<id>
  assert.equal(isUserLsPluginPath("/Users/alice/.gemini/config/plugins/agy-fast", "agy-fast"), true);
  assert.equal(isUserLsPluginPath("/home/u/.gemini/antigravity/plugins/my-plugin/", "my-plugin"), true);
  assert.equal(isUserLsPluginPath("C:\\Users\\bob\\.gemini\\config\\plugins\\bar", "bar"), true);

  // Rejected: builtin, direct ~/.gemini/plugins/<id>, mismatched pluginId, traversal, hidden/nested
  assert.equal(isUserLsPluginPath(""), false);
  assert.equal(isUserLsPluginPath("/Users/alice/.gemini/builtin/plugins/foo"), false);
  assert.equal(isUserLsPluginPath("C:\\Users\\alice\\.gemini\\builtin\\plugins\\foo"), false);
  assert.equal(isUserLsPluginPath("~/.gemini/plugins/foo"), false);
  assert.equal(isUserLsPluginPath("/Users/alice/.gemini/plugins/foo"), false);
  assert.equal(isUserLsPluginPath("/Users/alice/.gemini/.hidden/plugins/foo"), false);
  assert.equal(isUserLsPluginPath("/Users/alice/.gemini/config/plugins/agy-fast", "other-id"), false);
  assert.equal(isUserLsPluginPath("/Applications/Antigravity.app/Contents/Resources/plugins/builtin"), false);
  assert.equal(isUserLsPluginPath("/tmp/plugins/foo"), false);
  assert.equal(isUserLsPluginPath("/Users/alice/.gemini/config/plugins"), false);
  assert.equal(isUserLsPluginPath("/Users/alice/.gemini/config/plugins/foo/nested"), false);
  assert.equal(isUserLsPluginPath("/Users/alice/.gemini/config/plugins/../evil"), false);
  assert.equal(isUserLsPluginPath("/Users/alice/.gemini/config/plugins/.hidden"), false);
  assert.equal(isUserLsPluginPath("/Users/alice/.gemini/config/plugins/foo\nbar"), false);
});

test("canToggleLsPlugin handles forceDisabled (custom & default reason), invalid/empty ID, and normal plugin", () => {
  assert.deepEqual(canToggleLsPlugin(makePlugin({ pluginId: "agy-fast" })), {
    allowed: true,
  });

  // Builtin plugins can still be toggled
  assert.deepEqual(
    canToggleLsPlugin(makePlugin({ pluginId: "builtin-search", isBuiltin: true, path: "" })),
    { allowed: true },
  );

  // forceDisabled with custom reason
  const customBlocked = canToggleLsPlugin(
    makePlugin({
      pluginId: "policy-plugin",
      forceDisabled: true,
      disabledReason: "企业策略禁止启用",
    }),
  );
  assert.equal(customBlocked.allowed, false);
  assert.equal(customBlocked.reason, "企业策略禁止启用");

  // forceDisabled with fallback reason
  const defaultBlocked = canToggleLsPlugin(
    makePlugin({
      pluginId: "policy-plugin",
      forceDisabled: true,
      disabledReason: "   ",
    }),
  );
  assert.equal(defaultBlocked.allowed, false);
  assert.match(defaultBlocked.reason ?? "", /策略/);

  // Empty pluginId / path / name
  const missingId = canToggleLsPlugin(
    makePlugin({
      pluginId: "",
      path: "",
      name: "",
    }),
  );
  assert.equal(missingId.allowed, false);
  assert.match(missingId.reason ?? "", /插件标识/);

  // Illegal pluginId (path traversal, control chars, >128 chars) blocked on toggle too
  for (const badId of ["../evil", "a/b", ".hidden", "bad\nid", "x".repeat(129)]) {
    const res = canToggleLsPlugin(makePlugin({ pluginId: badId }));
    assert.equal(res.allowed, false, `expected toggle to reject pluginId ${JSON.stringify(badId)}`);
  }
});

test("canUninstallLsPlugin rejects builtin, builtin path, managed, invalid id, mismatched path, and non-user paths", () => {
  // Allowed user plugin (regular & symlink)
  assert.deepEqual(canUninstallLsPlugin(makePlugin({ pluginId: "fast-tools" })), {
    allowed: true,
  });
  assert.deepEqual(
    canUninstallLsPlugin(
      makePlugin({
        pluginId: "linked-plugin",
        path: "/Users/alice/.gemini/config/plugins/linked-plugin",
        isSymlink: true,
      }),
    ),
    { allowed: true },
  );

  // Builtin rejected by flag
  const builtin = canUninstallLsPlugin(
    makePlugin({ pluginId: "builtin-core", isBuiltin: true }),
  );
  assert.equal(builtin.allowed, false);
  assert.match(builtin.reason ?? "", /LS 内置插件不可卸载，仅支持停用/);

  // Builtin rejected by path even when isBuiltin is omitted/false
  const builtinByPath = canUninstallLsPlugin(
    makePlugin({
      pluginId: "core-tools",
      path: "/Users/alice/.gemini/builtin/plugins/core-tools",
      isBuiltin: false,
    }),
  );
  assert.equal(builtinByPath.allowed, false);
  assert.match(builtinByPath.reason ?? "", /LS 内置插件不可卸载，仅支持停用/);

  const builtinByWinPath = canUninstallLsPlugin(
    makePlugin({
      pluginId: "core-tools",
      path: "C:\\Users\\alice\\.gemini\\builtin\\plugins\\core-tools",
    }),
  );
  assert.equal(builtinByWinPath.allowed, false);
  assert.match(builtinByWinPath.reason ?? "", /LS 内置插件不可卸载，仅支持停用/);

  // Managed rejected
  const managed = canUninstallLsPlugin(
    makePlugin({ pluginId: "anticode-browser-routing", isManaged: true }),
  );
  assert.equal(managed.allowed, false);
  assert.match(managed.reason ?? "", /AntiCode 宿主托管插件不可手动卸载/);

  // Invalid pluginId rejected
  const invalidId = canUninstallLsPlugin(
    makePlugin({ pluginId: "../escape", path: "/Users/alice/.gemini/config/plugins/ok" }),
  );
  assert.equal(invalidId.allowed, false);
  assert.match(invalidId.reason ?? "", /插件标识/);

  // Mismatched pluginId vs path basename rejected
  const mismatched = canUninstallLsPlugin(
    makePlugin({
      pluginId: "plugin-a",
      path: "/Users/alice/.gemini/config/plugins/plugin-b",
    }),
  );
  assert.equal(mismatched.allowed, false);
  assert.match(mismatched.reason ?? "", /用户插件目录/);

  // Direct ~/.gemini/plugins/<id> rejected (aligned with backend)
  const directGeminiPlugins = canUninstallLsPlugin(
    makePlugin({
      pluginId: "foo",
      path: "/Users/alice/.gemini/plugins/foo",
    }),
  );
  assert.equal(directGeminiPlugins.allowed, false);
  assert.match(directGeminiPlugins.reason ?? "", /用户插件目录/);

  // Path outside user plugins directory rejected
  const outsidePath = canUninstallLsPlugin(
    makePlugin({ pluginId: "sys-plugin", path: "/opt/antigravity/plugins/sys-plugin" }),
  );
  assert.equal(outsidePath.allowed, false);
  assert.match(outsidePath.reason ?? "", /用户插件目录/);

  // Empty path rejected
  const emptyPath = canUninstallLsPlugin(
    makePlugin({ pluginId: "online-only", path: "" }),
  );
  assert.equal(emptyPath.allowed, false);
});

test("formatLsPluginToggleNotice distinguishes online RPC/MCP refresh and offline config.json write", () => {
  const item = makePlugin({ name: "Agy Fast", pluginId: "agy-fast" });

  const onlineRefreshed = formatLsPluginToggleNotice(item, false, {
    pluginId: "agy-fast",
    usedLsRpc: true,
    refreshedMcp: true,
    removedSymlink: false,
  });
  assert.match(onlineRefreshed, /已停用/);
  assert.match(onlineRefreshed, /Agy Fast/);
  assert.match(onlineRefreshed, /刷新 MCP/);

  const onlineNoMcp = formatLsPluginToggleNotice(item, true, {
    pluginId: "agy-fast",
    usedLsRpc: true,
    refreshedMcp: false,
    removedSymlink: false,
  });
  assert.match(onlineNoMcp, /已启用/);
  assert.match(onlineNoMcp, /通知语言服务器/);

  const offlineRefreshed = formatLsPluginToggleNotice(item, true, {
    pluginId: "agy-fast",
    usedLsRpc: false,
    refreshedMcp: true,
    removedSymlink: false,
  });
  assert.match(offlineRefreshed, /config\.json/);
  assert.match(offlineRefreshed, /刷新 MCP/);

  const offlineOnly = formatLsPluginToggleNotice(item, false, {
    pluginId: "agy-fast",
    usedLsRpc: false,
    refreshedMcp: false,
    removedSymlink: false,
  });
  assert.match(offlineOnly, /已停用/);
  assert.match(offlineOnly, /config\.json/);
  assert.match(offlineOnly, /重连或重启 LS/);
});

test("formatLsPluginUninstallNotice distinguishes symlink unlink, LS RPC uninstall, MCP refresh, and offline cleanup", () => {
  const item = makePlugin({ name: "My Plugin", pluginId: "my-plugin" });

  const symlinkRefreshed = formatLsPluginUninstallNotice(item, {
    pluginId: "my-plugin",
    usedLsRpc: true,
    refreshedMcp: true,
    removedSymlink: true,
  });
  assert.match(symlinkRefreshed, /软链接/);
  assert.match(symlinkRefreshed, /源目录未删除/);
  assert.match(symlinkRefreshed, /刷新 MCP/);

  const symlinkRpcOnly = formatLsPluginUninstallNotice(item, {
    pluginId: "my-plugin",
    usedLsRpc: true,
    refreshedMcp: false,
    removedSymlink: true,
  });
  assert.match(symlinkRpcOnly, /软链接/);
  assert.match(symlinkRpcOnly, /语言服务器/);

  const symlinkOffline = formatLsPluginUninstallNotice(item, {
    pluginId: "my-plugin",
    usedLsRpc: false,
    refreshedMcp: false,
    removedSymlink: true,
  });
  assert.match(symlinkOffline, /软链接/);
  assert.match(symlinkOffline, /config\.json/);

  const rpcRefreshed = formatLsPluginUninstallNotice(item, {
    pluginId: "my-plugin",
    usedLsRpc: true,
    refreshedMcp: true,
    removedSymlink: false,
  });
  assert.match(rpcRefreshed, /语言服务器卸载/);
  assert.match(rpcRefreshed, /刷新 MCP/);

  const rpcOnly = formatLsPluginUninstallNotice(item, {
    pluginId: "my-plugin",
    usedLsRpc: true,
    refreshedMcp: false,
    removedSymlink: false,
  });
  assert.match(rpcOnly, /语言服务器卸载/);
  assert.doesNotMatch(rpcOnly, /刷新 MCP/);

  const localRefreshed = formatLsPluginUninstallNotice(item, {
    pluginId: "my-plugin",
    usedLsRpc: false,
    refreshedMcp: true,
    removedSymlink: false,
  });
  assert.match(localRefreshed, /删除插件目录/);
  assert.match(localRefreshed, /刷新 MCP/);

  const offlineDeleted = formatLsPluginUninstallNotice(item, {
    pluginId: "my-plugin",
    usedLsRpc: false,
    refreshedMcp: false,
    removedSymlink: false,
  });
  assert.match(offlineDeleted, /删除插件目录/);
  assert.match(offlineDeleted, /config\.json/);
  assert.match(offlineDeleted, /重连或重启 LS/);
});

test("buildLsPluginUninstallConfirm produces danger confirm options for symlink and regular directory plugins", () => {
  const regular = buildLsPluginUninstallConfirm(
    makePlugin({
      name: "Fast Tools",
      pluginId: "fast-tools",
      path: "/Users/alice/.gemini/config/plugins/fast-tools",
      isSymlink: false,
    }),
  );
  assert.equal(regular.tone, "danger");
  assert.match(regular.title, /Fast Tools/);
  assert.match(regular.message, /Fast Tools/);
  assert.match(regular.message, /fast-tools/);
  assert.match(regular.message, /\/Users\/alice\/\.gemini\/config\/plugins\/fast-tools/);
  assert.match(regular.message, /将永久删除插件目录并清理 config\.json 中的配置项/);
  assert.equal(regular.confirmLabel, "确认卸载");

  const symlink = buildLsPluginUninstallConfirm(
    makePlugin({
      name: "Linked Dev",
      pluginId: "linked-dev",
      path: "/Users/alice/.gemini/config/plugins/linked-dev",
      isSymlink: true,
    }),
  );
  assert.equal(symlink.tone, "danger");
  assert.match(symlink.title, /Linked Dev/);
  assert.match(symlink.message, /Linked Dev/);
  assert.match(symlink.message, /linked-dev/);
  assert.match(symlink.message, /\/Users\/alice\/\.gemini\/config\/plugins\/linked-dev/);
  assert.match(symlink.message, /仅移除软链接，不会删除源目录/);
  assert.equal(symlink.confirmLabel, "确认解除链接");
});

test("formatLsPluginVersion, matchesLsPluginSearch, and optimistic list helpers work consistently", () => {
  assert.equal(formatLsPluginVersion("1.2.3"), "v1.2.3");
  assert.equal(formatLsPluginVersion("v2.0.0"), "v2.0.0");
  assert.equal(formatLsPluginVersion("  "), "");
  assert.equal(formatLsPluginVersion(undefined), "");

  const plugin = makePlugin({
    name: "Agy Fast",
    pluginId: "agy-fast-id",
    description: "Speed boost",
    path: "/home/u/.gemini/config/plugins/agy-fast-id",
  });
  assert.equal(matchesLsPluginSearch(plugin, ""), true);
  assert.equal(matchesLsPluginSearch(plugin, "AGY"), true);
  assert.equal(matchesLsPluginSearch(plugin, "fast-id"), true);
  assert.equal(matchesLsPluginSearch(plugin, "speed"), true);
  assert.equal(matchesLsPluginSearch(plugin, ".gemini/config"), true);
  assert.equal(matchesLsPluginSearch(plugin, "nonexistent"), false);

  const list = [
    makePlugin({ name: "One", pluginId: "p1", enabled: true }),
    makePlugin({ name: "Two", pluginId: "p2", enabled: false }),
  ];
  const toggled = applyLsPluginToggle(list, "p1", false);
  assert.equal(toggled[0].enabled, false);
  assert.equal(toggled[1].enabled, false);

  const removed = applyLsPluginUninstall(toggled, "p1");
  assert.equal(removed.length, 1);
  assert.equal(removed[0].pluginId, "p2");
});
