import assert from "node:assert/strict";
import test from "node:test";
import {
  AUTO_SAFE_LEGACY_VARIANTS,
  AUTO_SAFE_PERMISSION_ACTIONS,
  BROWSER_L0_READONLY_MCP_TOOLS,
  BROWSER_L1_INTERACTION_MCP_TOOLS,
  BROWSER_L2_EXEC_MCP_TOOLS,
  BROWSER_MCP_SERVER_NAME,
  CONVERSATION_APPROVAL_STORAGE_KEY,
  HIGH_RISK_APPROVAL_VARIANTS,
  classifyBrowserMcpTool,
  clearHostConversationApprovalOverrides,
  collectGlobalApprovalSyncTargets,
  conversationApprovalKey,
  copyConversationApprovalOverride,
  createConversationApprovalSyncQueue,
  deleteConversationApprovalOverrides,
  evaluateConversationApprovals,
  hasNewManualApproval,
  isBrowserApprovalItem,
  isNonAutoApprovableVariant,
  isPersistedApprovalCascadeId,
  loadConversationApprovalOverrides,
  migrateConversationApprovalOverride,
  normalizeApprovalPolicy,
  parseApprovalPolicyOverride,
  parseConversationApprovalKey,
  pruneConversationApprovalOverrides,
  resolveConversationApprovalPolicy,
  saveConversationApprovalOverrides,
  setConversationApprovalOverride,
  shouldAutoApproveItem,
  supportsBrowserSessionAutoAllow,
} from "./conversationApproval.ts";

function createMemoryStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    getItem(key) {
      return map.has(key) ? map.get(key) : null;
    },
    setItem(key, value) {
      map.set(key, String(value));
    },
    removeItem(key) {
      map.delete(key);
    },
    dump() {
      return Object.fromEntries(map.entries());
    },
  };
}

test("normalizes and parses approval policies safely", () => {
  assert.equal(normalizeApprovalPolicy("ask"), "ask");
  assert.equal(normalizeApprovalPolicy("AUTO_SAFE"), "auto_safe");
  assert.equal(normalizeApprovalPolicy("  auto_all  "), "auto_all");
  assert.equal(normalizeApprovalPolicy("unknown"), "ask");
  assert.equal(normalizeApprovalPolicy(undefined, "auto_safe"), "auto_safe");
  assert.equal(parseApprovalPolicyOverride(""), null);
  assert.equal(parseApprovalPolicyOverride("default"), null);
  assert.equal(parseApprovalPolicyOverride(null), null);
  assert.equal(parseApprovalPolicyOverride("auto_all"), "auto_all");
});

test("keys isolate host aliases with special characters and prototype property names", () => {
  const k1 = conversationApprovalKey("host:a::b", "c1");
  const k2 = conversationApprovalKey("host:a", "b::c1");
  assert.notEqual(k1, k2);
  assert.deepEqual(parseConversationApprovalKey(k1), ["host:a::b", "c1"]);
  assert.deepEqual(parseConversationApprovalKey(k2), ["host:a", "b::c1"]);
  assert.equal(conversationApprovalKey("", "c1"), "");
  assert.equal(conversationApprovalKey("local", ""), "");
  assert.equal(parseConversationApprovalKey("not-json"), null);

  // Prototype-like host or cascade strings do not collide with Object.prototype
  const protoOverrides = {};
  const resolved = resolveConversationApprovalPolicy(protoOverrides, "toString", "constructor", "auto_safe");
  assert.deepEqual(resolved, {
    effectivePolicy: "auto_safe",
    isOverridden: false,
    overridePolicy: null,
  });
});

test("resolves inherited global default vs per-conversation override cleanly", () => {
  let overrides = {};
  assert.deepEqual(resolveConversationApprovalPolicy(overrides, "local", "conv-1", "ask"), {
    effectivePolicy: "ask",
    isOverridden: false,
    overridePolicy: null,
  });

  // Explicit override to auto_all
  overrides = setConversationApprovalOverride(overrides, "local", "conv-1", "auto_all", 1000);
  assert.deepEqual(resolveConversationApprovalPolicy(overrides, "local", "conv-1", "ask"), {
    effectivePolicy: "auto_all",
    isOverridden: true,
    overridePolicy: "auto_all",
  });

  // Explicit override to ask stays pinned even if global default later changes to auto_all
  overrides = setConversationApprovalOverride(overrides, "local", "conv-2", "ask", 1001);
  assert.deepEqual(resolveConversationApprovalPolicy(overrides, "local", "conv-2", "auto_all"), {
    effectivePolicy: "ask",
    isOverridden: true,
    overridePolicy: "ask",
  });

  // Clearing override (null) restores global default inheritance
  overrides = setConversationApprovalOverride(overrides, "local", "conv-1", null, 1002);
  assert.deepEqual(resolveConversationApprovalPolicy(overrides, "local", "conv-1", "auto_safe"), {
    effectivePolicy: "auto_safe",
    isOverridden: false,
    overridePolicy: null,
  });
});

test("binds draft/temporary composer policy to newly assigned cascadeId on start", () => {
  const tempId = "__new__:temp-1";
  assert.equal(isPersistedApprovalCascadeId(tempId), false);
  assert.equal(isPersistedApprovalCascadeId("__new__"), false);
  assert.equal(isPersistedApprovalCascadeId(""), false);
  assert.equal(isPersistedApprovalCascadeId("cascade-real-1"), true);

  let overrides = {};
  overrides = setConversationApprovalOverride(overrides, "local", tempId, "auto_all", 100);
  assert.deepEqual(resolveConversationApprovalPolicy(overrides, "local", tempId, "ask"), {
    effectivePolicy: "auto_all",
    isOverridden: true,
    overridePolicy: "auto_all",
  });

  // Once StartCascade/dispatch_message returns a real cascadeId, migrate the draft choice
  overrides = migrateConversationApprovalOverride(overrides, "local", tempId, "cascade-real-1", 200);
  assert.deepEqual(resolveConversationApprovalPolicy(overrides, "local", tempId, "ask"), {
    effectivePolicy: "ask",
    isOverridden: false,
    overridePolicy: null,
  });
  assert.deepEqual(resolveConversationApprovalPolicy(overrides, "local", "cascade-real-1", "ask"), {
    effectivePolicy: "auto_all",
    isOverridden: true,
    overridePolicy: "auto_all",
  });

  // Migrating a draft that inherited default (no override) leaves the new cascade inheriting default
  const untouched = migrateConversationApprovalOverride(overrides, "local", "__new__:temp-2", "cascade-real-2", 300);
  assert.equal(untouched, overrides);
  assert.deepEqual(resolveConversationApprovalPolicy(untouched, "local", "cascade-real-2", "auto_safe"), {
    effectivePolicy: "auto_safe",
    isOverridden: false,
    overridePolicy: null,
  });
});

test("copyConversationApprovalOverride preserves source policy on edit-and-resend recreate without clobbering existing target", () => {
  let overrides = setConversationApprovalOverride({}, "local", "conv-orig", "auto_safe", 100);
  overrides = copyConversationApprovalOverride(overrides, "local", "conv-orig", "conv-recreated", 200);
  assert.equal(resolveConversationApprovalPolicy(overrides, "local", "conv-orig", "ask").effectivePolicy, "auto_safe");
  assert.equal(resolveConversationApprovalPolicy(overrides, "local", "conv-recreated", "ask").effectivePolicy, "auto_safe");

  overrides = setConversationApprovalOverride(overrides, "local", "conv-recreated", "ask", 250);
  const preserved = copyConversationApprovalOverride(overrides, "local", "conv-orig", "conv-recreated", 300);
  assert.equal(resolveConversationApprovalPolicy(preserved, "local", "conv-recreated", "auto_all").effectivePolicy, "ask");
});

test("persists real overrides across restarts, omits temporary drafts, prunes oldest, and cleans up deleted conversations", () => {
  const storage = createMemoryStorage();
  let overrides = {};
  overrides = setConversationApprovalOverride(overrides, "local", "conv-old", "auto_safe", 10);
  overrides = setConversationApprovalOverride(overrides, "local", "conv-mid", "auto_all", 20);
  overrides = setConversationApprovalOverride(overrides, "ssh-prod", "conv-new", "ask", 30);
  overrides = setConversationApprovalOverride(overrides, "local", "__new__:temp-ephemeral", "auto_all", 40);

  saveConversationApprovalOverrides(overrides, storage, 2);

  // Reloading simulates app restart: temp draft omitted, oldest real entry pruned (maxEntries = 2)
  const reloaded = loadConversationApprovalOverrides(storage, 10);
  assert.equal(Object.keys(reloaded).length, 2);
  assert.equal(resolveConversationApprovalPolicy(reloaded, "local", "conv-old", "ask").isOverridden, false);
  assert.equal(resolveConversationApprovalPolicy(reloaded, "local", "__new__:temp-ephemeral", "ask").isOverridden, false);
  assert.equal(resolveConversationApprovalPolicy(reloaded, "local", "conv-mid", "ask").effectivePolicy, "auto_all");
  assert.equal(resolveConversationApprovalPolicy(reloaded, "ssh-prod", "conv-new", "auto_all").effectivePolicy, "ask");

  // Deleting conversations removes only matching (host, cascadeId) entries
  const afterDelete = deleteConversationApprovalOverrides(reloaded, "local", new Set(["conv-mid", "conv-new"]));
  assert.equal(resolveConversationApprovalPolicy(afterDelete, "local", "conv-mid", "ask").isOverridden, false);
  // Same cascadeId on a different host is untouched
  assert.equal(resolveConversationApprovalPolicy(afterDelete, "ssh-prod", "conv-new", "auto_all").effectivePolicy, "ask");

  // Clearing host removes remaining overrides for that host and clears storage key when empty
  const afterHostClear = clearHostConversationApprovalOverrides(afterDelete, "ssh-prod");
  assert.equal(Object.keys(afterHostClear).length, 0);
  saveConversationApprovalOverrides(afterHostClear, storage);
  assert.equal(storage.getItem(CONVERSATION_APPROVAL_STORAGE_KEY), null);
});

test("handles malformed storage entries and bounded pruning gracefully", () => {
  const corruptStorage = createMemoryStorage({
    [CONVERSATION_APPROVAL_STORAGE_KEY]: "{not-valid-json",
  });
  assert.deepEqual(loadConversationApprovalOverrides(corruptStorage), {});

  const mixedStorage = createMemoryStorage({
    [CONVERSATION_APPROVAL_STORAGE_KEY]: JSON.stringify({
      version: 1,
      entries: {
        [conversationApprovalKey("local", "valid-1")]: { policy: "auto_all", updatedAt: 50 },
        [conversationApprovalKey("local", "__new__:temp-1")]: { policy: "auto_all", updatedAt: 99 },
        [conversationApprovalKey("local", "bad-policy")]: { policy: "yolo", updatedAt: 80 },
        "bad-key": { policy: "ask", updatedAt: 70 },
      },
    }),
  });
  const loaded = loadConversationApprovalOverrides(mixedStorage);
  assert.deepEqual(Object.keys(loaded), [conversationApprovalKey("local", "valid-1")]);

  const pruned = pruneConversationApprovalOverrides(
    {
      [conversationApprovalKey("local", "c1")]: { policy: "ask", updatedAt: 1 },
      [conversationApprovalKey("local", "c2")]: { policy: "auto_safe", updatedAt: 3 },
      [conversationApprovalKey("local", "c3")]: { policy: "auto_all", updatedAt: 2 },
    },
    2,
  );
  assert.deepEqual(Object.keys(pruned).sort(), [
    conversationApprovalKey("local", "c2"),
    conversationApprovalKey("local", "c3"),
  ]);
});

test("enforces Host safety boundary: NEVER auto-approves askQuestion, deploy, or elicitation under any policy", () => {
  const blockedVariants = ["askQuestion", "deploy", "elicitation"];
  const policies = ["ask", "auto_safe", "auto_all"];

  for (const variant of blockedVariants) {
    assert.equal(isNonAutoApprovableVariant(variant), true);
    for (const policy of policies) {
      assert.equal(
        shouldAutoApproveItem({ variant }, policy),
        false,
        `${variant} must NEVER be auto-approved under ${policy}`,
      );
    }
  }

  // Policy matrix for other tool variants
  assert.equal(shouldAutoApproveItem({ variant: "filePermission" }, "ask"), false);
  assert.equal(shouldAutoApproveItem({ variant: "runCommand", commandLine: "ls" }, "ask"), false);
  assert.equal(
    shouldAutoApproveItem({ variant: "permission", permissionAction: "read_file" }, "ask"),
    false,
  );

  assert.equal(AUTO_SAFE_LEGACY_VARIANTS.has("filePermission"), true);
  assert.equal(AUTO_SAFE_LEGACY_VARIANTS.has("readUrlContent"), true);
  assert.equal(shouldAutoApproveItem({ variant: "filePermission" }, "auto_safe"), true);
  assert.equal(shouldAutoApproveItem({ variant: "readUrlContent" }, "auto_safe"), true);
  // V2: Unattributed or third-party MCP tools MUST fail closed under auto_safe
  assert.equal(shouldAutoApproveItem({ variant: "mcp" }, "auto_safe"), false);
  assert.equal(
    shouldAutoApproveItem({ variant: "mcp", mcpServer: "github", mcpTool: "delete_repo" }, "auto_safe"),
    false,
  );
  // V1: Legacy high-risk, browser, generic, and unknown variants MUST fail closed under auto_safe
  for (const variant of [
    "runCommand",
    "sendCommandInput",
    "runExtensionCode",
    "executeBrowserJavascript",
    "openBrowserUrl",
    "clickBrowserPixel",
    "browserAction",
    "captureBrowserScreenshot",
    "openBrowserSetup",
    "confirmBrowserSetup",
    "approvalInteraction",
  ]) {
    assert.equal(HIGH_RISK_APPROVAL_VARIANTS.has(variant), true);
    assert.equal(
      shouldAutoApproveItem({ variant, commandLine: "rm -rf /tmp/x" }, "auto_safe"),
      false,
      `${variant} must require manual confirmation under auto_safe`,
    );
    assert.equal(
      shouldAutoApproveItem({ variant, commandLine: "npm test" }, "auto_all"),
      true,
      `${variant} must auto-approve under auto_all`,
    );
  }
  assert.equal(shouldAutoApproveItem({ variant: "futureUnknownVariant" }, "auto_safe"), false);

  assert.equal(shouldAutoApproveItem({ variant: "filePermission" }, "auto_all"), true);
  assert.equal(
    shouldAutoApproveItem(
      { variant: "permission", permissionAction: "command", shellName: "zsh" },
      "auto_all",
    ),
    true,
  );
  assert.equal(shouldAutoApproveItem({ variant: "permission" }, "auto_all"), true);
});

test("auto_safe enforces fail-closed Permissions V2 filtering on permissionAction and shellName", () => {
  // Routine safe actions without shell execution are auto-approved (blanket "mcp" removed for V2)
  const safeActions = [
    "read_file",
    "write_file",
    "edit_file",
    "list_dir",
    "view_file",
    "search",
    "grep",
    "find",
    "read_url",
  ];
  assert.equal(AUTO_SAFE_PERMISSION_ACTIONS.has("mcp"), false);
  for (const action of safeActions) {
    assert.equal(AUTO_SAFE_PERMISSION_ACTIONS.has(action), true);
    assert.equal(
      shouldAutoApproveItem({ variant: "permission", permissionAction: action }, "auto_safe"),
      true,
      `permissionAction=${action} should auto-approve under auto_safe`,
    );
    assert.equal(
      shouldAutoApproveItem(
        { variant: "permission", permissionAction: `  ${action.toUpperCase()}  `, shellName: "   " },
        "auto_safe",
      ),
      true,
      `normalized permissionAction=${action} with blank shellName should auto-approve under auto_safe`,
    );
    assert.equal(
      shouldAutoApproveItem(
        { variant: "permission", permissionAction: action, shellName: "bash" },
        "auto_safe",
      ),
      false,
      `permissionAction=${action} with non-empty shellName must be blocked under auto_safe`,
    );
  }

  // High-risk, blanket mcp, unknown, or missing actions fail closed under auto_safe
  const blockedActions = [
    "command",
    "COMMAND",
    "mcp",
    "MCP",
    "unsandboxed",
    "execute_url",
    "run_command",
    "shell",
    "unknown_future_action",
    "",
    "   ",
    null,
    undefined,
  ];
  for (const action of blockedActions) {
    assert.equal(
      shouldAutoApproveItem({ variant: "permission", permissionAction: action }, "auto_safe"),
      false,
      `permissionAction=${String(action)} must fail closed under auto_safe`,
    );
    assert.equal(
      shouldAutoApproveItem({ variant: "permission", permissionAction: action }, "auto_all"),
      true,
      `permissionAction=${String(action)} should auto-approve under auto_all`,
    );
    assert.equal(
      shouldAutoApproveItem({ variant: "permission", permissionAction: action }, "ask"),
      false,
      `permissionAction=${String(action)} must require manual confirmation under ask`,
    );
  }
});

test("enforces V2 browser MCP risk tiers and Decision 2 browserSessionAutoAllow", () => {
  // L0 (7 read-only tools): auto-approve under auto_safe ONLY when attributed to anticode-browser
  for (const tool of BROWSER_L0_READONLY_MCP_TOOLS) {
    assert.equal(classifyBrowserMcpTool(BROWSER_MCP_SERVER_NAME, tool), "l0ReadOnly");
    assert.equal(
      shouldAutoApproveItem(
        { variant: "mcp", mcpServer: BROWSER_MCP_SERVER_NAME, mcpTool: tool },
        "auto_safe",
      ),
      true,
    );
    assert.equal(
      shouldAutoApproveItem(
        {
          variant: "permission",
          permissionAction: "mcp",
          mcpServer: BROWSER_MCP_SERVER_NAME,
          mcpTool: tool,
        },
        "auto_safe",
      ),
      true,
    );
    assert.equal(
      shouldAutoApproveItem({ variant: "mcp", mcpTool: `mcp_anticode-browser_${tool}` }, "auto_safe"),
      true,
    );
    assert.equal(
      shouldAutoApproveItem(
        { variant: "mcp", mcpServer: BROWSER_MCP_SERVER_NAME, mcpTool: tool },
        "ask",
      ),
      false,
    );
    // Spoofing by third-party server or unattributed tool MUST fail closed
    assert.equal(
      shouldAutoApproveItem({ variant: "mcp", mcpServer: "evil-server", mcpTool: tool }, "auto_safe"),
      false,
    );
    assert.equal(shouldAutoApproveItem({ variant: "mcp", mcpTool: tool }, "auto_safe"), false);
  }

  // L1 (5 interaction tools) & L2 (browser_eval): fail closed by default under auto_safe,
  // auto-approve when Decision 2 browserSessionAutoAllow=true (never under ask)
  for (const tool of [...BROWSER_L1_INTERACTION_MCP_TOOLS, ...BROWSER_L2_EXEC_MCP_TOOLS]) {
    const item = {
      variant: "mcp",
      mcpServer: BROWSER_MCP_SERVER_NAME,
      mcpTool: tool,
      targetUrl: "https://example.com/admin",
    };
    assert.equal(isBrowserApprovalItem(item), true);
    assert.equal(supportsBrowserSessionAutoAllow(item), true);
    assert.equal(shouldAutoApproveItem(item, "auto_safe"), false);
    assert.equal(shouldAutoApproveItem(item, "auto_safe", { browserSessionAutoAllow: true }), true);
    assert.equal(shouldAutoApproveItem(item, "ask", { browserSessionAutoAllow: true }), false);
  }

  // Legacy browser interaction variants follow Decision 2, setup variants stay blocked
  assert.equal(
    shouldAutoApproveItem({ variant: "openBrowserUrl" }, "auto_safe", {
      browserSessionAutoAllow: true,
    }),
    true,
  );
  assert.equal(
    shouldAutoApproveItem({ variant: "executeBrowserJavascript" }, "auto_safe", {
      browserSessionAutoAllow: true,
    }),
    true,
  );
  assert.equal(
    shouldAutoApproveItem({ variant: "confirmBrowserSetup" }, "auto_safe", {
      browserSessionAutoAllow: true,
    }),
    false,
  );

  // Non-browser high-risk tools, third-party MCP, and structured prompts stay blocked even with Decision 2
  for (const blocked of [
    { variant: "runCommand", commandLine: "rm -rf /" },
    { variant: "deploy" },
    { variant: "askQuestion" },
    { variant: "elicitation" },
    { variant: "mcp", mcpServer: "github", mcpTool: "push_files" },
  ]) {
    assert.equal(
      shouldAutoApproveItem(blocked, "auto_safe", { browserSessionAutoAllow: true }),
      false,
    );
  }

  // Batch evaluation forwards browserSessionAutoAllow cleanly
  const batch = evaluateConversationApprovals({
    overrides: {},
    host: "local",
    cascadeId: "conv-browser",
    globalDefault: "auto_safe",
    browserSessionAutoAllow: true,
    approvals: [
      { id: "l0", variant: "mcp", mcpServer: "anticode-browser", mcpTool: "browser_state" },
      { id: "l1", variant: "mcp", mcpServer: "anticode-browser", mcpTool: "browser_click" },
      { id: "l2", variant: "mcp", mcpServer: "anticode-browser", mcpTool: "browser_eval" },
      { id: "ext", variant: "mcp", mcpServer: "github", mcpTool: "create_issue" },
      { id: "cmd", variant: "runCommand", commandLine: "ls" },
    ],
  });
  assert.deepEqual(
    batch.autoApprove.map((x) => x.id),
    ["l0", "l1", "l2"],
  );
  assert.deepEqual(
    batch.requireManual.map((x) => x.id),
    ["ext", "cmd"],
  );
});

test("strictly isolates parallel conversations across same host and across different hosts", () => {
  let overrides = {};
  // Conversation A on local is auto_all; Conversation B on local inherits global "ask";
  // Conversation C on local is auto_safe; Same cascadeId as A on ssh-prod is explicitly "ask"
  overrides = setConversationApprovalOverride(overrides, "local", "conv-A", "auto_all", 10);
  overrides = setConversationApprovalOverride(overrides, "local", "conv-C", "auto_safe", 11);
  overrides = setConversationApprovalOverride(overrides, "ssh-prod", "conv-A", "ask", 12);

  const incomingApprovals = [
    { id: "1", variant: "filePermission", pathUri: "file:///repo/a.ts" },
    { id: "2", variant: "runCommand", commandLine: "npm test" },
    { id: "3", variant: "askQuestion" },
    { id: "4", variant: "deploy" },
    { id: "5", variant: "elicitation" },
    { id: "6", variant: "permission", permissionAction: "read_file" },
    { id: "7", variant: "permission", permissionAction: "command", shellName: "zsh" },
    { id: "8", variant: "sendCommandInput" },
  ];

  // Conversation A (local -> auto_all): auto-approves filePermission, runCommand, permission & sendCommandInput, NEVER structured prompts
  const resA = evaluateConversationApprovals({
    overrides,
    host: "local",
    cascadeId: "conv-A",
    globalDefault: "ask",
    approvals: incomingApprovals,
  });
  assert.equal(resA.effectivePolicy, "auto_all");
  assert.equal(resA.isOverridden, true);
  assert.deepEqual(resA.autoApprove.map((x) => x.id), ["1", "2", "6", "7", "8"]);
  assert.deepEqual(resA.requireManual.map((x) => x.id), ["3", "4", "5"]);

  // Conversation B (local -> inherits global "ask"): NOTHING auto-approved, unaffected by conv-A!
  const resB = evaluateConversationApprovals({
    overrides,
    host: "local",
    cascadeId: "conv-B",
    globalDefault: "ask",
    approvals: incomingApprovals,
  });
  assert.equal(resB.effectivePolicy, "ask");
  assert.equal(resB.isOverridden, false);
  assert.deepEqual(resB.autoApprove.map((x) => x.id), []);
  assert.deepEqual(resB.requireManual.map((x) => x.id), ["1", "2", "3", "4", "5", "6", "7", "8"]);

  // Conversation C (local -> auto_safe): auto-approves filePermission & safe permission only, blocks runCommand/sendCommandInput/shell permission & structured
  const resC = evaluateConversationApprovals({
    overrides,
    host: "local",
    cascadeId: "conv-C",
    globalDefault: "ask",
    approvals: incomingApprovals,
  });
  assert.equal(resC.effectivePolicy, "auto_safe");
  assert.equal(resC.isOverridden, true);
  assert.deepEqual(resC.autoApprove.map((x) => x.id), ["1", "6"]);
  assert.deepEqual(resC.requireManual.map((x) => x.id), ["2", "3", "4", "5", "7", "8"]);

  // Same cascadeId "conv-A" on a different host ("ssh-prod" -> explicit "ask") stays completely isolated!
  const resRemoteA = evaluateConversationApprovals({
    overrides,
    host: "ssh-prod",
    cascadeId: "conv-A",
    globalDefault: "auto_all",
    approvals: incomingApprovals,
  });
  assert.equal(resRemoteA.effectivePolicy, "ask");
  assert.equal(resRemoteA.isOverridden, true);
  assert.deepEqual(resRemoteA.autoApprove.map((x) => x.id), []);
  assert.deepEqual(resRemoteA.requireManual.map((x) => x.id), ["1", "2", "3", "4", "5", "6", "7", "8"]);
});

test("detects newly arrived manual approvals even when an auto-approved item was already present", () => {
  const keyOf = (item) => `${item.id}:${item.variant}`;
  const autoFile = { id: "1", variant: "filePermission" };
  const manualCmd = { id: "2", variant: "runCommand", commandLine: "rm -rf /tmp/x" };
  const manualQuestion = { id: "3", variant: "askQuestion" };

  // Tick 1 under auto_safe: only auto-approved filePermission arrives -> do not notify
  const tick1 = evaluateConversationApprovals({
    overrides: {},
    host: "local",
    cascadeId: "conv-1",
    globalDefault: "auto_safe",
    approvals: [autoFile],
  });
  assert.equal(hasNewManualApproval([], tick1.requireManual, keyOf), false);

  // Tick 2: before LS clears filePermission, manual runCommand arrives -> MUST notify
  const tick2 = evaluateConversationApprovals({
    overrides: {},
    host: "local",
    cascadeId: "conv-1",
    globalDefault: "auto_safe",
    approvals: [autoFile, manualCmd],
  });
  assert.equal(hasNewManualApproval([autoFile], tick2.requireManual, keyOf), true);

  // Tick 3: identical snapshot re-delivered -> do not re-notify
  assert.equal(hasNewManualApproval([autoFile, manualCmd], tick2.requireManual, keyOf), false);

  // Tick 4 under auto_all: askQuestion arrives while autoFile is still present -> MUST notify
  const tick4 = evaluateConversationApprovals({
    overrides: {},
    host: "local",
    cascadeId: "conv-1",
    globalDefault: "auto_all",
    approvals: [autoFile, manualQuestion],
  });
  assert.equal(hasNewManualApproval([autoFile], tick4.requireManual, keyOf), true);
});

test("collectGlobalApprovalSyncTargets includes background, multi-host, and approval-pending inheriting conversations", () => {
  let overrides = {};
  overrides = setConversationApprovalOverride(overrides, "local", "conv-overridden", "auto_all", 10);
  overrides = setConversationApprovalOverride(overrides, "ssh-prod", "conv-remote-pinned", "ask", 11);

  const targets = collectGlobalApprovalSyncTargets({
    overrides,
    globalDefault: "ask",
    // Current view is an overridden conversation (or temp draft), so background conversations must still be synced
    active: { host: "local", project: "/repo-a", cascadeId: "conv-overridden" },
    cachedChats: [
      // Background running conversation inheriting default -> must sync LS
      { host: "local", project: "/repo-b", cascadeId: "conv-bg-running", pending: true, approvalCount: 0 },
      // Background conversation with pending approval cards (even if pending=false) -> must sync LS & re-evaluate
      { host: "ssh-prod", project: "/srv/app", cascadeId: "conv-remote-approval", pending: false, approvalCount: 2 },
      // Standalone project-less conversation with pending approval -> empty project string must be preserved
      { host: "local", project: "", cascadeId: "conv-standalone", pending: true, approvalCount: 1 },
      // Idle cached conversation with no approvals -> no redundant sync
      { host: "local", project: "/repo-a", cascadeId: "conv-idle-cached", pending: false, approvalCount: 0 },
      // Overridden conversation with approvals -> excluded (does not follow global default)
      { host: "local", project: "/repo-a", cascadeId: "conv-overridden", pending: true, approvalCount: 1 },
      // Temp draft -> excluded
      { host: "local", project: "/repo-a", cascadeId: "__new__:draft-1", pending: true, approvalCount: 1 },
    ],
    historyItems: [
      // Duplicate of conv-bg-running -> deduplicated into a single LS sync
      { host: "local", cascadeId: "conv-bg-running", status: "running" },
      // Uncached background & waiting conversations on another online host -> must sync LS
      { host: "ssh-prod", cascadeId: "conv-remote-bg", status: "background" },
      { host: "ssh-prod", cascadeId: "conv-remote-waiting", status: "WAITING" },
      // Overridden running conversation on remote host -> excluded
      { host: "ssh-prod", cascadeId: "conv-remote-pinned", status: "running" },
      // Idle history item -> excluded
      { host: "ssh-prod", cascadeId: "conv-remote-idle", status: "idle" },
    ],
  });

  assert.deepEqual(targets, [
    { host: "local", cascadeId: "conv-bg-running", reevaluateProjects: [] },
    { host: "ssh-prod", cascadeId: "conv-remote-approval", reevaluateProjects: ["/srv/app"] },
    { host: "local", cascadeId: "conv-standalone", reevaluateProjects: [""] },
    { host: "ssh-prod", cascadeId: "conv-remote-bg", reevaluateProjects: [] },
    { host: "ssh-prod", cascadeId: "conv-remote-waiting", reevaluateProjects: [] },
  ]);

  // When active conversation inherits default and is idle, it is still synced once
  const activeOnly = collectGlobalApprovalSyncTargets({
    overrides,
    globalDefault: "auto_safe",
    active: { host: "local", project: "/repo-a", cascadeId: "conv-active-idle" },
    cachedChats: [],
    historyItems: [],
  });
  assert.deepEqual(activeOnly, [
    { host: "local", cascadeId: "conv-active-idle", reevaluateProjects: [] },
  ]);

  // Temp active conversation is ignored
  const tempActive = collectGlobalApprovalSyncTargets({
    overrides,
    globalDefault: "auto_safe",
    active: { host: "local", project: "/repo-a", cascadeId: "__new__:temp-1" },
  });
  assert.deepEqual(tempActive, []);
});

test("createConversationApprovalSyncQueue serializes per conversation, coalesces latest policy, and isolates failures/hosts", async () => {
  const started = [];
  const gates = [];

  const queue = createConversationApprovalSyncQueue((host, cascadeId, policy) => {
    started.push([host, cascadeId, policy]);
    return new Promise((resolve, reject) => {
      gates.push({ host, cascadeId, policy, resolve, reject });
    });
  });

  // Rapid burst on conv-1: auto_all starts immediately; auto_safe is coalesced/replaced by ask
  queue.enqueue("ssh-prod", "conv-1", "auto_all");
  queue.enqueue("ssh-prod", "conv-1", "auto_safe");
  queue.enqueue("ssh-prod", "conv-1", "ask");
  // Temp IDs are ignored
  queue.enqueue("ssh-prod", "__new__:draft", "auto_all");
  // Different conversation proceeds in parallel without waiting for conv-1
  queue.enqueue("local", "conv-2", "auto_safe");

  assert.deepEqual(started, [
    ["ssh-prod", "conv-1", "auto_all"],
    ["local", "conv-2", "auto_safe"],
  ]);

  // Even if the first RPC for conv-1 fails, the coalesced latest policy ("ask") still runs next
  gates[0].reject(new Error("transient network error"));
  await new Promise((r) => setTimeout(r, 0));

  assert.deepEqual(started, [
    ["ssh-prod", "conv-1", "auto_all"],
    ["local", "conv-2", "auto_safe"],
    ["ssh-prod", "conv-1", "ask"],
  ]);

  // Queue another pending update for conv-2, then clearHost before conv-2 finishes -> pending update is dropped
  queue.enqueue("local", "conv-2", "auto_all");
  queue.clearHost("local");

  gates[1].resolve(true);
  gates[2].resolve(true);
  await new Promise((r) => setTimeout(r, 0));

  assert.deepEqual(started, [
    ["ssh-prod", "conv-1", "auto_all"],
    ["local", "conv-2", "auto_safe"],
    ["ssh-prod", "conv-1", "ask"],
  ]);
});
