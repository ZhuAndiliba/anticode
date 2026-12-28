/**
 * Pure TypeScript protocol helpers and types for Antigravity Language Server
 * Marketplace `<plugin-card>`, `customization://` links, installed-plugin
 * matching, and Plugin Auth provider/account normalization.
 *
 * Zero DOM, Tauri, or SolidJS runtime dependencies so `node --test` can import
 * this module directly.
 */

import type { CustomItem } from "./lsPlugins";

export type MarketplaceCustomizationKind = "plugin" | "skill";

export type MarketplaceCustomizationInfo = {
  id: string;
  marketplace: string;
  displayName: string;
  description: string;
  logo?: string;
  version?: string;
  kind: MarketplaceCustomizationKind;
  authorName?: string;
  authorUrl?: string;
  homepage?: string;
  repository?: string;
  forceDisabled?: boolean;
  disabledReason?: string;
  readme?: string;
  hasHooks?: boolean;
};

export type MarketplaceInstallConflict = {
  installDir: string;
  kind?: string;
  message: string;
};

export type MarketplaceInstallResult = {
  success: boolean;
  message?: string;
  installDir?: string;
  conflict?: MarketplaceInstallConflict;
};

export type PluginAuthAccountSource = "local" | "remote";

export type PluginAuthAccountItem = {
  accountId: string;
  alias?: string;
  identity?: string;
  needsAuth: boolean;
  needsAuthReason?: string;
  isDefault: boolean;
  label?: string;
  source?: PluginAuthAccountSource;
  cannotBeDefault?: boolean;
};

export type PluginAuthProviderItem = {
  plugin: string;
  provider: string;
  /** Raw LS provider type (e.g. `"oauth2"` | `"api_key"`). */
  providerType: string;
  domains: string[];
  scopes: string[];
  connected: boolean;
  identity?: string;
  needsAuth: boolean;
  needsAuthReason?: string;
  signInPending: boolean;
  lastSignInError?: string;
  optional?: boolean;
  clis: string[];
  description?: string;
  setupInstructions?: string;
  setupUrl?: string;
  accounts: PluginAuthAccountItem[];
};

export type PluginAuthSignInMode = "redirect" | "paste";

export type StartPluginAuthSignInResult = {
  authUrl: string;
  accountId?: string;
  mode: PluginAuthSignInMode;
};

export type SubmitPluginAuthSecretResult = {
  connected: boolean;
  accountId?: string;
};

export type PluginCardSegment =
  | { type: "markdown"; content: string }
  | { type: "pluginCard"; catalogId: string };

export const PLUGIN_CARD_CATALOG_ID_RE = /^[\w.@:/-]{1,256}$/;

const MAX_PLUGIN_DIR_CHARS = 128;
const CONTROL_CHAR_RE = /\p{Cc}/u;
const FORBIDDEN_DIR_CHAR_RE = /[\\/\p{Cc}]/u;
const CUSTOMIZATION_SCHEME = "customization://";
const PLUGIN_CARD_TAG = "plugin-card";

/**
 * Validates a Marketplace catalog ID against the official LS allowlist
 * (`/^[\\w.@:/-]{1,256}$/`) and rejects path-traversal segments (`.` / `..`).
 */
export function isValidCatalogId(id: string | null | undefined): boolean {
  if (typeof id !== "string" || !PLUGIN_CARD_CATALOG_ID_RE.test(id)) {
    return false;
  }
  const segments = id.split("/");
  if (segments.some((seg) => seg === "." || seg === "..")) {
    return false;
  }
  return true;
}

/**
 * Mirrors `isSafeLsPluginId` from `lsPlugins.ts` without runtime cross-file import.
 */
function isSafePluginDirId(id: string): boolean {
  if (!id || !id.trim()) return false;
  if (FORBIDDEN_DIR_CHAR_RE.test(id)) return false;
  const trimmed = id.trim();
  if (Array.from(trimmed).length > MAX_PLUGIN_DIR_CHARS) return false;
  if (trimmed === "." || trimmed === "..") return false;
  if (trimmed.startsWith(".")) return false;
  if (trimmed.includes("..")) return false;
  return true;
}

/**
 * Mirrors `resolveLsPluginId` from `lsPlugins.ts` without runtime cross-file import.
 */
function resolvePluginDirId(
  item: Pick<CustomItem, "pluginId" | "path" | "name">,
): string {
  const explicitRaw = item.pluginId ?? "";
  if (explicitRaw.trim().length > 0) {
    return CONTROL_CHAR_RE.test(explicitRaw) ? explicitRaw : explicitRaw.trim();
  }

  const trimmedPath = (item.path ?? "").trim().replace(/[\\/]+$/, "");
  if (trimmedPath) {
    const segments = trimmedPath.split(/[\\/]+/).filter(Boolean);
    if (segments.length > 0) {
      const lastRaw = segments[segments.length - 1];
      const last = CONTROL_CHAR_RE.test(lastRaw) ? lastRaw : lastRaw.trim();
      if (last && last !== "." && last !== ".." && !/^[a-zA-Z]:$/.test(last)) {
        return last;
      }
    }
  }

  const nameRaw = item.name ?? "";
  if (nameRaw.trim().length > 0) {
    return CONTROL_CHAR_RE.test(nameRaw) ? nameRaw : nameRaw.trim();
  }
  return "";
}

/**
 * Parses `customization://<dir>` hrefs into a validated, decoded plugin directory ID.
 * Rejects control characters, path traversal (`..`, `.`), leading dots, path
 * separators (raw or percent-encoded), invalid percent sequences, and oversized IDs.
 */
export function parseCustomizationHref(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  if (CONTROL_CHAR_RE.test(raw)) return null;

  const trimmed = raw.trim();
  if (!trimmed || trimmed.length <= CUSTOMIZATION_SCHEME.length) return null;
  if (!trimmed.slice(0, CUSTOMIZATION_SCHEME.length).toLowerCase().startsWith(CUSTOMIZATION_SCHEME)) {
    return null;
  }

  let rest = trimmed.slice(CUSTOMIZATION_SCHEME.length);
  // Allow at most a single trailing literal slash (e.g. `customization://github/`).
  if (rest.endsWith("/") && rest.length > 1) {
    rest = rest.slice(0, -1);
  }
  if (!rest || rest.includes("/") || rest.includes("\\")) {
    return null;
  }

  let decoded: string;
  try {
    decoded = decodeURIComponent(rest);
  } catch {
    return null;
  }

  if (CONTROL_CHAR_RE.test(decoded)) return null;
  const normalized = decoded.trim();
  if (!normalized || !isSafePluginDirId(normalized)) {
    return null;
  }
  return normalized;
}

// --- `<plugin-card>` Markdown scanner ---------------------------------------

interface FenceLine {
  char: "`" | "~";
  len: number;
  restEmpty: boolean;
}

function matchFenceLine(line: string): FenceLine | null {
  let i = 0;
  while (i < line.length && i < 3 && line[i] === " ") i++;
  const ch = line[i];
  if (ch !== "`" && ch !== "~") return null;
  let j = i;
  while (j < line.length && line[j] === ch) j++;
  const len = j - i;
  if (len < 3) return null;
  const rest = line.slice(j).trim();
  if (ch === "`" && rest.includes("`")) return null;
  return { char: ch, len, restEmpty: rest === "" };
}

function isEscapedAt(text: string, index: number): boolean {
  let backslashes = 0;
  for (let i = index - 1; i >= 0 && text[i] === "\\"; i--) {
    backslashes++;
  }
  return backslashes % 2 === 1;
}

function findInlineCodeEnd(text: string, openEnd: number, tickLen: number): number {
  let i = openEnd;
  while (i < text.length) {
    // CommonMark inline code spans do not cross blank lines.
    if (text[i] === "\n" && text[i + 1] === "\n") {
      return -1;
    }
    if (text[i] === "`") {
      let run = 0;
      while (i + run < text.length && text[i + run] === "`") run++;
      if (run === tickLen) {
        return i + run;
      }
      i += run;
      continue;
    }
    i++;
  }
  return -1;
}

interface ParsedPluginCardTag {
  catalogId: string;
  end: number;
}

function tryParsePluginCardTagAt(text: string, start: number): ParsedPluginCardTag | null {
  if (text[start] !== "<") return null;
  const nameStart = start + 1;
  const nameEnd = nameStart + PLUGIN_CARD_TAG.length;
  if (nameEnd >= text.length) return null;
  if (text.slice(nameStart, nameEnd).toLowerCase() !== PLUGIN_CARD_TAG) return null;

  // Must be followed by whitespace before attributes (rejects `<plugin-card-extra>`).
  if (!/\s/.test(text[nameEnd])) return null;

  let i = nameEnd;
  let catalogId: string | null = null;
  let selfClosing = false;
  let openEnd = -1;

  while (i < text.length) {
    while (i < text.length && /\s/.test(text[i])) i++;
    if (i >= text.length) return null;

    if (text[i] === "/" && text[i + 1] === ">") {
      selfClosing = true;
      openEnd = i + 2;
      break;
    }
    if (text[i] === ">") {
      selfClosing = false;
      openEnd = i + 1;
      break;
    }
    if (text[i] === "<" || text[i] === "\0") {
      return null;
    }

    // Parse attribute name.
    const attrStart = i;
    while (i < text.length && /[A-Za-z0-9_:@.-]/.test(text[i])) i++;
    if (i === attrStart) return null;
    const attrName = text.slice(attrStart, i).toLowerCase();

    while (i < text.length && /\s/.test(text[i])) i++;

    let attrValue: string | null = null;
    let quoted = false;
    if (text[i] === "=") {
      i++;
      while (i < text.length && /\s/.test(text[i])) i++;
      if (i >= text.length) return null;
      const q = text[i];
      if (q === '"' || q === "'") {
        quoted = true;
        i++;
        const valStart = i;
        while (i < text.length && text[i] !== q) {
          if (text[i] === "\n") return null;
          i++;
        }
        if (i >= text.length) return null;
        attrValue = text.slice(valStart, i);
        i++; // consume closing quote
      } else {
        const valStart = i;
        while (i < text.length && !/[\s/>"'<=`]/.test(text[i])) i++;
        if (i === valStart) return null;
        attrValue = text.slice(valStart, i);
      }
    }

    if (attrName === "catalog-id" && quoted && attrValue !== null) {
      const candidate = attrValue.trim();
      if (isValidCatalogId(candidate)) {
        catalogId = candidate;
      } else {
        return null;
      }
    }
  }

  if (openEnd < 0 || !catalogId) {
    return null;
  }

  if (selfClosing) {
    return { catalogId, end: openEnd };
  }

  // Scan for matching `</plugin-card>`, stripping any injected inner nodes/text.
  // Abort if we hit another `<plugin-card`, a blank line, or a code fence so an
  // unclosed opening tag never swallows subsequent valid content or cards.
  let k = openEnd;
  while (k < text.length) {
    if (text[k] === "\n") {
      if (text[k + 1] === "\n") return null;
      const nextLineEnd = text.indexOf("\n", k + 1);
      const nextLine = text.slice(k + 1, nextLineEnd >= 0 ? nextLineEnd : text.length);
      if (matchFenceLine(nextLine)) return null;
      k++;
      continue;
    }
    if (text[k] === "<") {
      const closeMatch = text.slice(k).match(/^<\/plugin-card[ \t]*>/i);
      if (closeMatch) {
        return { catalogId, end: k + closeMatch[0].length };
      }
      if (/^<plugin-card(?=[\s/>]|$)/i.test(text.slice(k))) {
        return null;
      }
    }
    k++;
  }

  return null;
}

/**
 * Checks whether a single line consists solely of a valid `<plugin-card>` tag
 * (paired or self-closing, single or double quotes, case-insensitive, tolerating
 * extra whitespace and stripping any inner children).
 * Returns the validated `catalogId` or `null`.
 */
export function parsePluginCardLine(line: string | null | undefined): string | null {
  if (typeof line !== "string" || line.includes("\n") || line.includes("\r")) {
    return null;
  }
  const trimmed = line.trim();
  if (!trimmed || trimmed[0] !== "<") return null;
  const parsed = tryParsePluginCardTagAt(trimmed, 0);
  if (!parsed || parsed.end !== trimmed.length) {
    return null;
  }
  return parsed.catalogId;
}

function cleanTextSegmentBeforeCard(raw: string): string {
  // Trim trailing horizontal whitespace and blank lines immediately preceding a card,
  // while preserving leading indentation of the earlier block.
  return raw.replace(/[ \t]*\n?$/, "").replace(/\n+$/, "").replace(/[ \t]+$/, "");
}

function cleanTextSegmentAfterCard(raw: string): string {
  // If text continues on the same line right after a card, drop horizontal separator spaces;
  // if it starts on a following line, strip only leading newlines so indentation stays intact.
  if (raw.startsWith("\n")) {
    return raw.replace(/^\n+/, "");
  }
  return raw.replace(/^[ \t]+/, "");
}

/**
 * Splits a Markdown document into ordered `markdown` and standalone `pluginCard`
 * segments:
 * - Recognizes `<plugin-card catalog-id="..."></plugin-card>`, single-quoted
 *   attributes, and self-closing `<plugin-card catalog-id="..." />` (case-insensitive,
 *   whitespace-tolerant).
 * - Strips any injected inner nodes/text inside `<plugin-card>...</plugin-card>`.
 * - Splits inline tags embedded inside paragraph text into separate `markdown` +
 *   `pluginCard` + `markdown` blocks so cards never nest inside `<p>`.
 * - Never matches tags inside fenced code blocks (`` ``` `` / `~~~`) or inline
 *   backtick code spans (`` `...` `` / ``` ``...`` ```).
 */
export function extractPluginCardSegments(text: string): PluginCardSegment[] {
  if (!text) return [];
  const normalized = text.includes("\r") ? text.replace(/\r\n?/g, "\n") : text;

  const matches: Array<{ start: number; end: number; catalogId: string }> = [];
  let inFence = false;
  let fenceChar: "`" | "~" | "" = "";
  let fenceLen = 0;
  let i = 0;

  while (i < normalized.length) {
    const atLineStart = i === 0 || normalized[i - 1] === "\n";
    if (atLineStart) {
      let nl = normalized.indexOf("\n", i);
      const hasNl = nl >= 0;
      if (!hasNl) nl = normalized.length;
      const line = normalized.slice(i, nl);
      const fence = matchFenceLine(line);
      if (fence) {
        if (!inFence) {
          inFence = true;
          fenceChar = fence.char;
          fenceLen = fence.len;
          i = hasNl ? nl + 1 : normalized.length;
          continue;
        }
        if (fence.char === fenceChar && fence.len >= fenceLen && fence.restEmpty) {
          inFence = false;
          fenceChar = "";
          fenceLen = 0;
          i = hasNl ? nl + 1 : normalized.length;
          continue;
        }
      }
      if (inFence) {
        i = hasNl ? nl + 1 : normalized.length;
        continue;
      }
    }

    if (inFence) {
      i++;
      continue;
    }

    const ch = normalized[i];

    // Skip inline code spans of any backtick run length.
    if (ch === "`" && !isEscapedAt(normalized, i)) {
      let run = 0;
      while (i + run < normalized.length && normalized[i + run] === "`") run++;
      const codeEnd = findInlineCodeEnd(normalized, i + run, run);
      if (codeEnd >= 0) {
        i = codeEnd;
        continue;
      }
      i += run;
      continue;
    }

    // Check `<plugin-card ...>` outside code and unescaped.
    if (ch === "<" && !isEscapedAt(normalized, i)) {
      const parsed = tryParsePluginCardTagAt(normalized, i);
      if (parsed) {
        matches.push({ start: i, end: parsed.end, catalogId: parsed.catalogId });
        i = parsed.end;
        continue;
      }
    }

    i++;
  }

  if (matches.length === 0) {
    return [{ type: "markdown", content: normalized }];
  }

  const segments: PluginCardSegment[] = [];
  let cursor = 0;

  for (let mIdx = 0; mIdx < matches.length; mIdx++) {
    const m = matches[mIdx];
    let between = normalized.slice(cursor, m.start);
    if (mIdx > 0) {
      between = cleanTextSegmentAfterCard(between);
    }
    between = cleanTextSegmentBeforeCard(between);
    if (between.trim().length > 0) {
      segments.push({ type: "markdown", content: between });
    }
    segments.push({ type: "pluginCard", catalogId: m.catalogId });
    cursor = m.end;
  }

  const tail = cleanTextSegmentAfterCard(normalized.slice(cursor));
  if (tail.trim().length > 0) {
    segments.push({ type: "markdown", content: tail });
  }

  return segments;
}

/** Alias matching `implementation_plan.md` naming. */
export const splitPluginCardBlocks = extractPluginCardSegments;

// --- Installed plugin matching ----------------------------------------------

/**
 * Extracts the final slash-separated segment of a catalog ID
 * (e.g. `"antigravity-plugins-official/plugin/github"` -> `"github"`).
 */
export function extractCatalogIdLeaf(catalogId: string): string {
  const trimmed = catalogId.trim();
  if (!trimmed) return "";
  const parts = trimmed.split("/").filter(Boolean);
  return parts.length > 0 ? parts[parts.length - 1] : "";
}

/**
 * Matches a marketplace entry against installed LS plugins:
 * 1. Exact `installedFromId === entry.id` with compatible marketplace
 *    (`!entry.marketplace || !p.installedFromMarketplace || p.installedFromMarketplace === entry.marketplace`),
 *    preferring an explicit marketplace match when both exist.
 * 2. Fallback only for plugins without `installedFromId` whose safe directory ID
 *    strictly equals the catalog ID leaf and whose marketplace does not conflict.
 */
export function matchInstalledPlugin(
  entry: Pick<MarketplaceCustomizationInfo, "id"> & { marketplace?: string },
  installedPlugins: readonly CustomItem[],
): CustomItem | null {
  const entryId = entry?.id?.trim() ?? "";
  if (!entryId || !Array.isArray(installedPlugins) || installedPlugins.length === 0) {
    return null;
  }
  const entryMarketplace = entry.marketplace?.trim() ?? "";

  // Pass 1: exact `installedFromId` match.
  let looseExactMatch: CustomItem | null = null;
  for (const plugin of installedPlugins) {
    const pFromId = plugin.installedFromId?.trim() ?? "";
    if (!pFromId || pFromId !== entryId) continue;
    const pFromMp = plugin.installedFromMarketplace?.trim() ?? "";
    if (entryMarketplace && pFromMp && pFromMp !== entryMarketplace) {
      continue;
    }
    if (entryMarketplace && pFromMp === entryMarketplace) {
      return plugin;
    }
    if (!looseExactMatch) {
      looseExactMatch = plugin;
    }
  }
  if (looseExactMatch) {
    return looseExactMatch;
  }

  // Pass 2: fallback by safe directory ID when candidate has no `installedFromId`
  // and no marketplace conflict.
  const leaf = extractCatalogIdLeaf(entryId);
  if (!leaf || !isSafePluginDirId(leaf)) {
    return null;
  }

  for (const plugin of installedPlugins) {
    if (plugin.installedFromId?.trim()) continue;
    const pFromMp = plugin.installedFromMarketplace?.trim() ?? "";
    if (entryMarketplace && pFromMp && pFromMp !== entryMarketplace) {
      continue;
    }
    const dirId = resolvePluginDirId(plugin);
    if (isSafePluginDirId(dirId) && dirId === leaf) {
      return plugin;
    }
  }

  return null;
}

// --- Plugin Auth provider & account normalization ---------------------------

/**
 * Returns `true` for OAuth plugin auth providers.
 * LS 2.43.0 uses `"oauth2"` (also tolerates `"oauth"` for forward/legacy safety).
 */
export function isOAuthProvider(
  provider: Pick<PluginAuthProviderItem, "providerType"> | string | null | undefined,
): boolean {
  const raw = typeof provider === "string" ? provider : provider?.providerType;
  const normalized = (raw ?? "").trim().toLowerCase();
  return normalized === "oauth2" || normalized === "oauth";
}

/**
 * Returns `true` for API key / secret-based plugin auth providers (`"api_key"`).
 */
export function isApiKeyProvider(
  provider: Pick<PluginAuthProviderItem, "providerType"> | string | null | undefined,
): boolean {
  const raw = typeof provider === "string" ? provider : provider?.providerType;
  const normalized = (raw ?? "").trim().toLowerCase();
  return normalized === "api_key" || normalized === "apikey" || normalized === "basic";
}

/**
 * Normalizes a `PluginAuthProviderItem`'s accounts list (aligned with official `vht`):
 * - If `accounts.length > 0`, returns a cloned list ensuring `cannotBeDefault` accounts
 *   are never marked default, and if no account is marked default, marks the first
 *   account eligible to be default (`!cannotBeDefault`) as `isDefault: true`.
 * - If `accounts` is empty but `provider.connected` is `true`, synthesizes a single
 *   default account `{ accountId: "", alias: provider.identity || "default", identity: provider.identity, needsAuth: provider.needsAuth, isDefault: true }`.
 * - Otherwise returns `[]`.
 */
export function normalizeAuthAccounts(
  provider: PluginAuthProviderItem,
): PluginAuthAccountItem[] {
  const rawAccounts = Array.isArray(provider.accounts) ? provider.accounts : [];

  if (rawAccounts.length > 0) {
    const normalized: PluginAuthAccountItem[] = rawAccounts.map((acc) => ({
      ...acc,
      accountId: acc.accountId ?? "",
      needsAuth: Boolean(acc.needsAuth),
      isDefault: Boolean(acc.isDefault) && !acc.cannotBeDefault,
    }));

    if (!normalized.some((acc) => acc.isDefault)) {
      const firstEligible = normalized.find((acc) => !acc.cannotBeDefault);
      if (firstEligible) {
        firstEligible.isDefault = true;
      }
    }
    return normalized;
  }

  if (provider.connected) {
    const synthesized: PluginAuthAccountItem = {
      accountId: "",
      alias: provider.identity || "default",
      identity: provider.identity,
      needsAuth: Boolean(provider.needsAuth),
      isDefault: true,
    };
    if (provider.needsAuthReason !== undefined) {
      synthesized.needsAuthReason = provider.needsAuthReason;
    }
    return [synthesized];
  }

  return [];
}

/**
 * Returns `true` when a non-optional provider has no connected accounts or at
 * least one account requires (re-)authentication.
 */
export function providerNeedsSignIn(provider: PluginAuthProviderItem): boolean {
  if (provider.optional) return false;
  const accounts = normalizeAuthAccounts(provider);
  return accounts.length === 0 || accounts.some((acc) => acc.needsAuth);
}

/**
 * Returns `true` if any auth provider belonging to a plugin requires sign-in.
 */
export function pluginNeedsSignIn(providers: readonly PluginAuthProviderItem[]): boolean {
  return providers.some((provider) => providerNeedsSignIn(provider));
}

/**
 * Groups a flat list of `PluginAuthProviderItem` by `provider.plugin` directory ID.
 */
export function groupAuthProvidersByPlugin(
  providers: readonly PluginAuthProviderItem[],
): Record<string, PluginAuthProviderItem[]> {
  const grouped: Record<string, PluginAuthProviderItem[]> = {};
  for (const item of providers) {
    const key = item.plugin?.trim();
    if (!key) continue;
    if (!grouped[key]) {
      grouped[key] = [];
    }
    grouped[key].push(item);
  }
  return grouped;
}

/**
 * Validates that an external OAuth authorization URL uses `https://` or local
 * loopback `http://localhost` / `http://127.0.0.1` / `http://[::1]`.
 */
export function isSafeExternalAuthUrl(raw: string | null | undefined): boolean {
  if (typeof raw !== "string") return false;
  const trimmed = raw.trim();
  if (!trimmed || CONTROL_CHAR_RE.test(trimmed)) return false;
  try {
    const url = new URL(trimmed);
    if (url.username || url.password) return false;
    if (url.protocol === "https:") return true;
    if (url.protocol === "http:") {
      const host = url.hostname.toLowerCase();
      return host === "localhost" || host === "127.0.0.1" || host === "[::1]" || host === "::1";
    }
    return false;
  } catch {
    return false;
  }
}
