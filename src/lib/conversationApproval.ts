import type { ApprovalPolicy } from "../types";

export type { ApprovalPolicy };

export type ConversationApprovalOverride = ApprovalPolicy | null;

export type ConversationApprovalOverrideEntry = {
  policy: ApprovalPolicy;
  updatedAt: number;
};

export type ConversationApprovalOverrides = Record<string, ConversationApprovalOverrideEntry>;

export type ResolvedConversationApproval = {
  effectivePolicy: ApprovalPolicy;
  isOverridden: boolean;
  overridePolicy: ApprovalPolicy | null;
};

export type BrowserToolRiskTier = "l0ReadOnly" | "l1Interact" | "l2CodeExec";

export type ApprovalDecisionItem = {
  variant: string;
  commandLine?: string | null;
  pathUri?: string | null;
  permissionAction?: string | null;
  shellName?: string | null;
  mcpServer?: string | null;
  mcpTool?: string | null;
  targetUrl?: string | null;
  detail?: string | null;
};

export type ApprovalDecisionOptions = {
  /**
   * Decision 2: under `auto_safe`, when the user opts into "本会话浏览器全自动放行",
   * built-in browser L1 interaction & L2 `browser_eval` actions auto-approve for the
   * current conversation across both `localhost` and external sites.
   */
  browserSessionAutoAllow?: boolean;
};

export type ApprovalStorageLike = Pick<Storage, "getItem" | "setItem" | "removeItem">;

export const CONVERSATION_APPROVAL_STORAGE_KEY = "ag.conversationApprovalPolicies.v1";
export const MAX_STORED_CONVERSATION_APPROVAL_OVERRIDES = 500;
export const BROWSER_MCP_SERVER_NAME = "anticode-browser";

/**
 * Core Host safety boundary: these structured user-interaction approval variants
 * must NEVER be auto-approved regardless of global or per-conversation policy.
 */
export const NON_AUTO_APPROVABLE_VARIANTS: ReadonlySet<string> = new Set([
  "askQuestion",
  "deploy",
  "elicitation",
]);

/**
 * Built-in `anticode-browser` L0 pure read-only MCP tools (7 tools).
 * Auto-approved under `auto_safe` (still gated by host HumanTakeover lock).
 */
export const BROWSER_L0_READONLY_MCP_TOOLS: ReadonlySet<string> = new Set([
  "browser_state",
  "browser_snapshot",
  "browser_dom_query",
  "browser_wait",
  "browser_screenshot",
  "browser_console",
  "browser_network",
]);

/**
 * Built-in `anticode-browser` L1 page-interaction MCP tools (5 tools).
 */
export const BROWSER_L1_INTERACTION_MCP_TOOLS: ReadonlySet<string> = new Set([
  "browser_tabs",
  "browser_navigate",
  "browser_click",
  "browser_type",
  "browser_scroll",
]);

/**
 * Built-in `anticode-browser` L2 script-execution MCP tools (1 tool).
 */
export const BROWSER_L2_EXEC_MCP_TOOLS: ReadonlySet<string> = new Set([
  "browser_eval",
]);

/**
 * Legacy LS browser variants gated under `auto_safe` unless `browserSessionAutoAllow` is enabled.
 */
export const LEGACY_BROWSER_INTERACTION_VARIANTS: ReadonlySet<string> = new Set([
  "openBrowserUrl",
  "executeBrowserJavascript",
  "captureBrowserScreenshot",
  "clickBrowserPixel",
  "browserAction",
]);

/**
 * Legacy LS browser setup variants that always require confirmation under `auto_safe`.
 */
export const LEGACY_BROWSER_SETUP_VARIANTS: ReadonlySet<string> = new Set([
  "openBrowserSetup",
  "confirmBrowserSetup",
]);

/**
 * High-risk legacy approval variants that require manual confirmation under `auto_safe`.
 */
export const HIGH_RISK_APPROVAL_VARIANTS: ReadonlySet<string> = new Set([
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
]);

/**
 * Explicit fail-closed allowlist of non-MCP legacy variants allowed under `auto_safe`.
 */
export const AUTO_SAFE_LEGACY_VARIANTS: ReadonlySet<string> = new Set([
  "filePermission",
  "readUrlContent",
]);

/**
 * Permissions V2 (`variant === "permission"`) resource actions explicitly allowed
 * under `auto_safe` when no shell execution is involved. Blanket `"mcp"` is excluded
 * so only verified `anticode-browser` L0 read-only tools auto-approve by default.
 */
export const AUTO_SAFE_PERMISSION_ACTIONS: ReadonlySet<string> = new Set([
  "read_file",
  "write_file",
  "edit_file",
  "list_dir",
  "view_file",
  "search",
  "grep",
  "find",
  "read_url",
]);

const NEW_CHAT_KEY = "__new__";
const TEMP_CHAT_PREFIX = "__new__:";

function isTempCascadeId(cascadeId: string | null | undefined): boolean {
  return !cascadeId || cascadeId === NEW_CHAT_KEY || cascadeId.startsWith(TEMP_CHAT_PREFIX);
}

export function isPersistedApprovalCascadeId(cascadeId: string | null | undefined): boolean {
  return !isTempCascadeId(cascadeId);
}

export function parseApprovalPolicyOverride(raw?: string | null): ApprovalPolicy | null {
  if (typeof raw !== "string") return null;
  const normalized = raw.trim().toLowerCase();
  if (normalized === "ask" || normalized === "auto_safe" || normalized === "auto_all") {
    return normalized;
  }
  return null;
}

export function normalizeApprovalPolicy(
  raw?: string | null,
  fallback: ApprovalPolicy = "ask",
): ApprovalPolicy {
  return parseApprovalPolicyOverride(raw) ?? fallback;
}

/**
 * Produces an unambiguous, collision-free composite key for `(hostAlias, cascadeId)`.
 * Returns `""` if either identifier is missing.
 */
export function conversationApprovalKey(hostAlias: string, cascadeId: string): string {
  if (!hostAlias || !cascadeId) return "";
  return JSON.stringify([hostAlias, cascadeId]);
}

export function parseConversationApprovalKey(key: string): [hostAlias: string, cascadeId: string] | null {
  if (!key) return null;
  try {
    const parsed: unknown = JSON.parse(key);
    if (
      Array.isArray(parsed) &&
      parsed.length === 2 &&
      typeof parsed[0] === "string" &&
      typeof parsed[1] === "string" &&
      parsed[0].length > 0 &&
      parsed[1].length > 0
    ) {
      return [parsed[0], parsed[1]];
    }
  } catch {
    // Ignore malformed key
  }
  return null;
}

export function resolveConversationApprovalPolicy(
  overrides: ConversationApprovalOverrides,
  host: string,
  cascadeId: string | null | undefined,
  globalDefault?: ApprovalPolicy | string | null,
): ResolvedConversationApproval {
  const normalizedGlobal = normalizeApprovalPolicy(globalDefault, "ask");
  const key = conversationApprovalKey(host, cascadeId ?? "");
  if (key && Object.hasOwn(overrides, key)) {
    const entry = overrides[key];
    const overridePolicy = parseApprovalPolicyOverride(entry?.policy);
    if (overridePolicy) {
      return {
        effectivePolicy: overridePolicy,
        isOverridden: true,
        overridePolicy,
      };
    }
  }
  return {
    effectivePolicy: normalizedGlobal,
    isOverridden: false,
    overridePolicy: null,
  };
}

export function pruneConversationApprovalOverrides(
  overrides: ConversationApprovalOverrides,
  maxEntries = MAX_STORED_CONVERSATION_APPROVAL_OVERRIDES,
): ConversationApprovalOverrides {
  const limit = Math.max(0, Math.floor(maxEntries));
  const entries = Object.entries(overrides);
  if (entries.length <= limit) return overrides;
  if (limit === 0) return {};

  entries.sort((a, b) => {
    const diff = (b[1]?.updatedAt ?? 0) - (a[1]?.updatedAt ?? 0);
    if (diff !== 0) return diff;
    return a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0;
  });

  const next: ConversationApprovalOverrides = {};
  for (let i = 0; i < limit; i++) {
    const [key, value] = entries[i];
    next[key] = value;
  }
  return next;
}

export function setConversationApprovalOverride(
  overrides: ConversationApprovalOverrides,
  host: string,
  cascadeId: string,
  policy: ConversationApprovalOverride,
  now = Date.now(),
  maxEntries = MAX_STORED_CONVERSATION_APPROVAL_OVERRIDES,
): ConversationApprovalOverrides {
  const key = conversationApprovalKey(host, cascadeId);
  if (!key) return overrides;

  if (policy === null) {
    if (!Object.hasOwn(overrides, key)) return overrides;
    const next = { ...overrides };
    delete next[key];
    return next;
  }

  const validPolicy = parseApprovalPolicyOverride(policy);
  if (!validPolicy) return overrides;

  const existing = Object.hasOwn(overrides, key) ? overrides[key] : undefined;
  const timestamp = Number.isFinite(now) ? now : Date.now();
  if (existing && existing.policy === validPolicy && existing.updatedAt === timestamp) {
    return overrides;
  }

  const next: ConversationApprovalOverrides = {
    ...overrides,
    [key]: { policy: validPolicy, updatedAt: timestamp },
  };
  return pruneConversationApprovalOverrides(next, maxEntries);
}

/**
 * Migrates a draft/temporary conversation's chosen approval override to the newly created
 * persisted `(host, toCascadeId)` once the cascade starts (or when temp IDs are reconciled).
 */
export function migrateConversationApprovalOverride(
  overrides: ConversationApprovalOverrides,
  host: string,
  fromCascadeId: string,
  toCascadeId: string,
  now = Date.now(),
  maxEntries = MAX_STORED_CONVERSATION_APPROVAL_OVERRIDES,
): ConversationApprovalOverrides {
  if (!host || !fromCascadeId || !toCascadeId || fromCascadeId === toCascadeId) {
    return overrides;
  }
  const fromKey = conversationApprovalKey(host, fromCascadeId);
  if (!fromKey || !Object.hasOwn(overrides, fromKey)) return overrides;

  const existing = overrides[fromKey];
  const validPolicy = parseApprovalPolicyOverride(existing?.policy);
  const next = { ...overrides };
  delete next[fromKey];

  if (!validPolicy) return next;

  const toKey = conversationApprovalKey(host, toCascadeId);
  const timestamp = Number.isFinite(now) ? now : Date.now();
  next[toKey] = { policy: validPolicy, updatedAt: timestamp };
  return pruneConversationApprovalOverrides(next, maxEntries);
}

/**
 * Copies an existing conversation's approval override to another conversation on the same host
 * (e.g. when edit-and-resend recreates a conversation) without overwriting an existing target override.
 */
export function copyConversationApprovalOverride(
  overrides: ConversationApprovalOverrides,
  host: string,
  fromCascadeId: string,
  toCascadeId: string,
  now = Date.now(),
  maxEntries = MAX_STORED_CONVERSATION_APPROVAL_OVERRIDES,
): ConversationApprovalOverrides {
  if (!host || !fromCascadeId || !toCascadeId || fromCascadeId === toCascadeId) {
    return overrides;
  }
  const fromKey = conversationApprovalKey(host, fromCascadeId);
  const toKey = conversationApprovalKey(host, toCascadeId);
  if (!fromKey || !toKey || !Object.hasOwn(overrides, fromKey) || Object.hasOwn(overrides, toKey)) {
    return overrides;
  }
  const validPolicy = parseApprovalPolicyOverride(overrides[fromKey]?.policy);
  if (!validPolicy) return overrides;

  const timestamp = Number.isFinite(now) ? now : Date.now();
  return pruneConversationApprovalOverrides(
    {
      ...overrides,
      [toKey]: { policy: validPolicy, updatedAt: timestamp },
    },
    maxEntries,
  );
}

export function deleteConversationApprovalOverrides(
  overrides: ConversationApprovalOverrides,
  host: string,
  deletedCascadeIds: Iterable<string>,
): ConversationApprovalOverrides {
  if (!host) return overrides;
  let next: ConversationApprovalOverrides | null = null;
  for (const cascadeId of deletedCascadeIds) {
    const key = conversationApprovalKey(host, cascadeId);
    if (!key || !Object.hasOwn(next ?? overrides, key)) continue;
    if (!next) next = { ...overrides };
    delete next[key];
  }
  return next ?? overrides;
}

export function clearHostConversationApprovalOverrides(
  overrides: ConversationApprovalOverrides,
  host: string,
): ConversationApprovalOverrides {
  if (!host) return overrides;
  let changed = false;
  const next: ConversationApprovalOverrides = {};
  for (const [key, value] of Object.entries(overrides)) {
    const parsed = parseConversationApprovalKey(key);
    if (parsed && parsed[0] === host) {
      changed = true;
      continue;
    }
    next[key] = value;
  }
  return changed ? next : overrides;
}

function defaultApprovalStorage(): ApprovalStorageLike | null {
  try {
    if (typeof globalThis !== "undefined" && "localStorage" in globalThis && globalThis.localStorage) {
      return globalThis.localStorage;
    }
  } catch {
    // Restricted storage environment
  }
  return null;
}

function sanitizePersistedOverrides(
  rawEntries: Record<string, unknown>,
  maxEntries: number,
): ConversationApprovalOverrides {
  const sanitized: ConversationApprovalOverrides = {};
  for (const [key, value] of Object.entries(rawEntries)) {
    const parsedKey = parseConversationApprovalKey(key);
    if (!parsedKey) continue;
    const [, cascadeId] = parsedKey;
    if (!isPersistedApprovalCascadeId(cascadeId)) continue;

    let policy: ApprovalPolicy | null = null;
    let updatedAt = 0;

    if (typeof value === "string") {
      policy = parseApprovalPolicyOverride(value);
    } else if (value && typeof value === "object") {
      const record = value as { policy?: unknown; updatedAt?: unknown };
      if (typeof record.policy === "string") {
        policy = parseApprovalPolicyOverride(record.policy);
      }
      if (typeof record.updatedAt === "number" && Number.isFinite(record.updatedAt)) {
        updatedAt = record.updatedAt;
      }
    }

    if (!policy) continue;
    sanitized[conversationApprovalKey(parsedKey[0], parsedKey[1])] = {
      policy,
      updatedAt,
    };
  }
  return pruneConversationApprovalOverrides(sanitized, maxEntries);
}

export function loadConversationApprovalOverrides(
  storage: ApprovalStorageLike | null = defaultApprovalStorage(),
  maxEntries = MAX_STORED_CONVERSATION_APPROVAL_OVERRIDES,
): ConversationApprovalOverrides {
  if (!storage) return {};
  try {
    const raw = storage.getItem(CONVERSATION_APPROVAL_STORAGE_KEY);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};

    const record = parsed as { version?: unknown; entries?: unknown };
    if (record.version === 1 && record.entries && typeof record.entries === "object" && !Array.isArray(record.entries)) {
      return sanitizePersistedOverrides(record.entries as Record<string, unknown>, maxEntries);
    }
    return sanitizePersistedOverrides(parsed as Record<string, unknown>, maxEntries);
  } catch {
    return {};
  }
}

export function saveConversationApprovalOverrides(
  overrides: ConversationApprovalOverrides,
  storage: ApprovalStorageLike | null = defaultApprovalStorage(),
  maxEntries = MAX_STORED_CONVERSATION_APPROVAL_OVERRIDES,
): void {
  if (!storage) return;
  try {
    const persisted = sanitizePersistedOverrides(overrides, maxEntries);
    if (Object.keys(persisted).length === 0) {
      storage.removeItem(CONVERSATION_APPROVAL_STORAGE_KEY);
      return;
    }
    storage.setItem(
      CONVERSATION_APPROVAL_STORAGE_KEY,
      JSON.stringify({ version: 1, entries: persisted }),
    );
  } catch {
    // Ignore storage quota / privacy errors
  }
}

export function isNonAutoApprovableVariant(variant: string): boolean {
  return NON_AUTO_APPROVABLE_VARIANTS.has(variant);
}

const BUILTIN_BROWSER_TOOL_PREFIXES = [
  "mcp_anticode-browser_",
  "mcp_anticode_browser_",
  "anticode-browser:",
  "anticode-browser/",
  "anticode-browser.",
  "anticode_browser:",
  "anticode_browser/",
  "anticode_browser.",
] as const;

function isBuiltinBrowserMcpServer(server: string): boolean {
  const norm = server.trim().toLowerCase();
  return norm === BROWSER_MCP_SERVER_NAME || norm === "anticode_browser";
}

function stripBuiltinBrowserToolPrefix(rawTool: string): {
  hasBuiltinPrefix: boolean;
  toolName: string;
} {
  const lower = rawTool.trim().toLowerCase();
  for (const prefix of BUILTIN_BROWSER_TOOL_PREFIXES) {
    if (lower.startsWith(prefix)) {
      return { hasBuiltinPrefix: true, toolName: lower.slice(prefix.length) };
    }
  }
  return { hasBuiltinPrefix: false, toolName: lower };
}

/**
 * Classifies an MCP tool strictly belonging to the built-in `anticode-browser` MCP server.
 * Prevents third-party MCP servers from spoofing L0 read-only tool names.
 */
export function classifyBrowserMcpTool(
  server?: string | null,
  tool?: string | null,
): BrowserToolRiskTier | null {
  if (typeof tool !== "string") return null;
  const trimmedTool = tool.trim();
  if (!trimmedTool) return null;

  const { hasBuiltinPrefix, toolName } = stripBuiltinBrowserToolPrefix(trimmedTool);
  if (!toolName) return null;

  const trimmedServer = typeof server === "string" ? server.trim() : "";
  if (trimmedServer.length > 0) {
    if (!isBuiltinBrowserMcpServer(trimmedServer)) return null;
  } else if (!hasBuiltinPrefix) {
    return null;
  }

  if (BROWSER_L0_READONLY_MCP_TOOLS.has(toolName)) return "l0ReadOnly";
  if (BROWSER_L1_INTERACTION_MCP_TOOLS.has(toolName)) return "l1Interact";
  if (BROWSER_L2_EXEC_MCP_TOOLS.has(toolName)) return "l2CodeExec";
  return null;
}

export function classifyApprovalBrowserTier(item: ApprovalDecisionItem): BrowserToolRiskTier | null {
  const isV2Mcp =
    item.variant === "permission" &&
    (item.permissionAction ?? "").trim().toLowerCase() === "mcp";

  if (item.variant === "mcp" || isV2Mcp) {
    const toolCandidate = item.mcpTool ?? item.detail ?? null;
    return classifyBrowserMcpTool(item.mcpServer, toolCandidate);
  }

  if (item.variant === "executeBrowserJavascript") return "l2CodeExec";
  if (LEGACY_BROWSER_INTERACTION_VARIANTS.has(item.variant)) return "l1Interact";
  return null;
}

/**
 * Returns `true` if the approval item is a browser action eligible for the Decision 2
 * "本会话浏览器全自动放行" toggle under `auto_safe`.
 */
export function isBrowserApprovalItem(item: ApprovalDecisionItem): boolean {
  return classifyApprovalBrowserTier(item) !== null;
}

export function supportsBrowserSessionAutoAllow(item: ApprovalDecisionItem): boolean {
  const tier = classifyApprovalBrowserTier(item);
  return tier === "l1Interact" || tier === "l2CodeExec";
}

/**
 * Pure Host enforcement predicate for a single approval request under an effective policy.
 * Must stay 100% isomorphic with Rust `src-tauri/src/approval_policy.rs`.
 * Strictly blocks `askQuestion`, `deploy`, and `elicitation` regardless of policy, and
 * enforces strict fail-closed allowlisting under `auto_safe`.
 */
export function shouldAutoApproveItem(
  item: ApprovalDecisionItem,
  policy: ApprovalPolicy,
  options?: ApprovalDecisionOptions,
): boolean {
  if (isNonAutoApprovableVariant(item.variant)) return false;
  if (policy === "ask") return false;
  if (policy === "auto_all") return true;
  if (policy !== "auto_safe") return false;

  const browserSessionAutoAllow = options?.browserSessionAutoAllow === true;
  const browserTier = classifyApprovalBrowserTier(item);

  if (item.variant === "permission") {
    if (typeof item.shellName === "string" && item.shellName.trim().length > 0) {
      return false;
    }
    const action = (item.permissionAction ?? "").trim().toLowerCase();
    if (action === "mcp") {
      if (browserTier === "l0ReadOnly") return true;
      if (browserTier === "l1Interact" || browserTier === "l2CodeExec") {
        return browserSessionAutoAllow;
      }
      return false;
    }
    return AUTO_SAFE_PERMISSION_ACTIONS.has(action);
  }

  if (item.variant === "mcp") {
    if (browserTier === "l0ReadOnly") return true;
    if (browserTier === "l1Interact" || browserTier === "l2CodeExec") {
      return browserSessionAutoAllow;
    }
    return false;
  }

  if (LEGACY_BROWSER_INTERACTION_VARIANTS.has(item.variant)) {
    return browserSessionAutoAllow;
  }

  if (LEGACY_BROWSER_SETUP_VARIANTS.has(item.variant)) {
    return false;
  }

  return AUTO_SAFE_LEGACY_VARIANTS.has(item.variant);
}

/**
 * Evaluates a batch of approval requests strictly for the specific `(host, cascadeId)`
 * conversation, isolating parallel conversations from one another.
 */
export function evaluateConversationApprovals<T extends ApprovalDecisionItem>(params: {
  overrides: ConversationApprovalOverrides;
  host: string;
  cascadeId: string;
  globalDefault?: ApprovalPolicy | string | null;
  approvals: readonly T[];
  browserSessionAutoAllow?: boolean;
}): {
  effectivePolicy: ApprovalPolicy;
  isOverridden: boolean;
  autoApprove: T[];
  requireManual: T[];
} {
  const { effectivePolicy, isOverridden } = resolveConversationApprovalPolicy(
    params.overrides,
    params.host,
    params.cascadeId,
    params.globalDefault,
  );
  const options: ApprovalDecisionOptions = {
    browserSessionAutoAllow: params.browserSessionAutoAllow === true,
  };
  const autoApprove: T[] = [];
  const requireManual: T[] = [];
  for (const item of params.approvals) {
    if (shouldAutoApproveItem(item, effectivePolicy, options)) {
      autoApprove.push(item);
    } else {
      requireManual.push(item);
    }
  }
  return { effectivePolicy, isOverridden, autoApprove, requireManual };
}

/**
 * Returns true if `requireManual` contains at least one approval item whose key
 * was not already present in `prevApprovals`. Prevents an earlier auto-approved
 * item still present in `prevApprovals` from suppressing desktop notifications
 * for a newly arrived manual approval.
 */
export function hasNewManualApproval<T>(
  prevApprovals: readonly T[],
  requireManual: readonly T[],
  keyOf: (item: T) => string,
): boolean {
  if (requireManual.length === 0) return false;
  if (prevApprovals.length === 0) return true;
  const prevKeys = new Set(prevApprovals.map(keyOf));
  return requireManual.some((item) => !prevKeys.has(keyOf(item)));
}

const ACTIVE_HISTORY_APPROVAL_STATUSES: ReadonlySet<string> = new Set([
  "running",
  "background",
  "waiting",
]);

export type ChatApprovalCacheEntry = {
  host: string;
  project: string;
  cascadeId: string;
  pending?: boolean;
  approvalCount?: number;
};

export type HistoryApprovalEntry = {
  host: string;
  cascadeId: string;
  status?: string | null;
};

export type GlobalApprovalSyncTarget = {
  host: string;
  cascadeId: string;
  reevaluateProjects: string[];
};

/**
 * Collects all persisted conversations that inherit the global default approval policy
 * (not overridden) and need LS resyncing and/or pending-approval re-evaluation when the
 * global default changes:
 * - the currently selected conversation (if persisted and inheriting default);
 * - any cached conversation across projects/hosts that is pending or has pending approvals;
 * - any active (`running` / `background` / `waiting`) conversation from online host history.
 */
export function collectGlobalApprovalSyncTargets(params: {
  overrides: ConversationApprovalOverrides;
  globalDefault?: ApprovalPolicy | string | null;
  active?: { host: string; project: string; cascadeId: string } | null;
  cachedChats?: readonly ChatApprovalCacheEntry[];
  historyItems?: readonly HistoryApprovalEntry[];
}): GlobalApprovalSyncTarget[] {
  const targetMap = new Map<
    string,
    { host: string; cascadeId: string; reevaluateProjects: Set<string> }
  >();

  const addTarget = (host: string, cascadeId: string, reevaluateProject?: string) => {
    if (!host || !isPersistedApprovalCascadeId(cascadeId)) return;
    const resolved = resolveConversationApprovalPolicy(
      params.overrides,
      host,
      cascadeId,
      params.globalDefault,
    );
    if (resolved.isOverridden) return;
    const key = conversationApprovalKey(host, cascadeId);
    if (!key) return;
    let entry = targetMap.get(key);
    if (!entry) {
      entry = { host, cascadeId, reevaluateProjects: new Set<string>() };
      targetMap.set(key, entry);
    }
    if (reevaluateProject !== undefined) {
      entry.reevaluateProjects.add(reevaluateProject);
    }
  };

  if (params.active) {
    addTarget(params.active.host, params.active.cascadeId);
  }

  for (const chat of params.cachedChats ?? []) {
    const hasApprovals = (chat.approvalCount ?? 0) > 0;
    if (chat.pending || hasApprovals) {
      addTarget(chat.host, chat.cascadeId, hasApprovals ? chat.project : undefined);
    }
  }

  for (const item of params.historyItems ?? []) {
    const status = (item.status ?? "").trim().toLowerCase();
    if (ACTIVE_HISTORY_APPROVAL_STATUSES.has(status)) {
      addTarget(item.host, item.cascadeId);
    }
  }

  const results: GlobalApprovalSyncTarget[] = [];
  for (const entry of targetMap.values()) {
    results.push({
      host: entry.host,
      cascadeId: entry.cascadeId,
      reevaluateProjects: [...entry.reevaluateProjects],
    });
  }
  return results;
}

/**
 * Serializes LS conversation approval policy sync calls per `(host, cascadeId)` and
 * coalesces rapid bursts so only the latest target policy is sent once the in-flight
 * RPC finishes, preventing out-of-order overwrites on high-latency hosts.
 */
export function createConversationApprovalSyncQueue(
  send: (host: string, cascadeId: string, effectivePolicy: ApprovalPolicy) => Promise<unknown>,
): {
  enqueue: (host: string, cascadeId: string, effectivePolicy: ApprovalPolicy) => void;
  clearConversation: (host: string, cascadeId: string) => void;
  clearHost: (host: string) => void;
} {
  const inflight = new Set<string>();
  const pending = new Map<string, { host: string; cascadeId: string; policy: ApprovalPolicy }>();

  async function drain(key: string): Promise<void> {
    inflight.add(key);
    try {
      while (true) {
        const next = pending.get(key);
        if (!next) break;
        pending.delete(key);
        try {
          await send(next.host, next.cascadeId, next.policy);
        } catch {
          // Best-effort sync: errors must not stall later updates for the same conversation
        }
      }
    } finally {
      inflight.delete(key);
      if (pending.has(key)) {
        void drain(key);
      }
    }
  }

  return {
    enqueue(host: string, cascadeId: string, effectivePolicy: ApprovalPolicy) {
      if (!host || !isPersistedApprovalCascadeId(cascadeId)) return;
      const key = conversationApprovalKey(host, cascadeId);
      if (!key) return;
      pending.set(key, { host, cascadeId, policy: effectivePolicy });
      if (!inflight.has(key)) {
        void drain(key);
      }
    },
    clearConversation(host: string, cascadeId: string) {
      const key = conversationApprovalKey(host, cascadeId);
      if (key) pending.delete(key);
    },
    clearHost(host: string) {
      if (!host) return;
      for (const key of [...pending.keys()]) {
        const parsed = parseConversationApprovalKey(key);
        if (parsed && parsed[0] === host) {
          pending.delete(key);
        }
      }
    },
  };
}
