import type { BrowserPickedElement } from "../types";

export const CONSOLE_BUFFER_LIMIT = 500;
export const NETWORK_BUFFER_LIMIT = 300;
export const MAX_CITATION_CHARS = 4000;
export const MAX_NETWORK_BODY_BYTES = 64 * 1024;

export type BrowserConsoleLevel = "log" | "info" | "warn" | "error" | "debug";

export type BrowserConsoleEntry = {
  id: string;
  seq: number;
  level: BrowserConsoleLevel;
  text: string;
  stack?: string | null;
  sourceUrl?: string | null;
  lineNumber?: number | null;
  columnNumber?: number | null;
  timestampMs: number;
  repeatCount: number;
};

export type BrowserNetworkEntry = {
  requestId: string;
  method: string;
  url: string;
  resourceType: string;
  status?: number | null;
  statusText?: string | null;
  failed?: boolean;
  errorText?: string | null;
  requestHeaders?: Record<string, string>;
  responseHeaders?: Record<string, string>;
  postData?: string | null;
  encodedDataLength?: number | null;
  startedAtMs: number;
  durationMs?: number | null;
  mimeType?: string | null;
  responseBody?: string | null;
  responseBodyTruncated?: boolean;
};

export type ConsoleLevelFilter = "all" | "error" | "warn" | "log";
export type NetworkKindFilter = "all" | "fetch" | "doc" | "asset" | "failed";

export type BrowserDebugCitation = {
  kind: "console" | "network" | "console-batch" | "element";
  label: string;
  markdownBody: string;
};

export const DEFAULT_BROWSER_SESSION_KEY = "default";

const SENSITIVE_HEADER_KEYS: ReadonlySet<string> = new Set([
  "authorization",
  "proxy-authorization",
  "cookie",
  "set-cookie",
  "x-api-key",
  "x-auth-token",
  "x-csrf-token",
  "x-xsrf-token",
  "api-key",
]);

const BEARER_TOKEN_RE = /(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi;

const CONSOLE_CSS_PROPS: ReadonlySet<string> = new Set([
  "color",
  "background",
  "background-color",
  "background-image",
  "background-position",
  "background-repeat",
  "background-size",
  "background-clip",
  "font",
  "font-size",
  "font-weight",
  "font-family",
  "font-style",
  "font-variant",
  "line-height",
  "letter-spacing",
  "word-spacing",
  "text-align",
  "text-decoration",
  "text-transform",
  "text-shadow",
  "text-indent",
  "text-overflow",
  "white-space",
  "vertical-align",
  "padding",
  "padding-top",
  "padding-right",
  "padding-bottom",
  "padding-left",
  "margin",
  "margin-top",
  "margin-right",
  "margin-bottom",
  "margin-left",
  "border",
  "border-top",
  "border-right",
  "border-bottom",
  "border-left",
  "border-width",
  "border-style",
  "border-color",
  "border-radius",
  "outline",
  "outline-offset",
  "display",
  "visibility",
  "opacity",
  "width",
  "min-width",
  "max-width",
  "height",
  "min-height",
  "max-height",
  "box-shadow",
  "box-sizing",
  "overflow",
  "overflow-x",
  "overflow-y",
  "position",
  "top",
  "right",
  "bottom",
  "left",
  "z-index",
  "float",
  "clear",
  "cursor",
  "content",
  "transform",
  "filter",
  "transition",
  "animation",
  "align-items",
  "justify-content",
  "gap",
]);

const CSS_VALUE_KEYWORDS: ReadonlySet<string> = new Set([
  "transparent",
  "currentcolor",
  "inherit",
  "initial",
  "unset",
  "revert",
  "none",
  "auto",
  "normal",
  "bold",
  "bolder",
  "lighter",
  "italic",
  "oblique",
  "underline",
  "overline",
  "line-through",
  "solid",
  "dashed",
  "dotted",
  "double",
  "groove",
  "ridge",
  "inset",
  "outset",
  "hidden",
  "visible",
  "scroll",
  "clip",
  "ellipsis",
  "block",
  "inline",
  "inline-block",
  "flex",
  "inline-flex",
  "grid",
  "center",
  "left",
  "right",
  "top",
  "bottom",
  "middle",
  "baseline",
  "justify",
  "start",
  "end",
  "nowrap",
  "pre",
  "pre-wrap",
  "pre-line",
  "break-word",
  "break-all",
  "pointer",
  "default",
  "text",
  "move",
  "not-allowed",
  "relative",
  "absolute",
  "fixed",
  "sticky",
  "static",
  "cover",
  "contain",
  "repeat",
  "no-repeat",
  "repeat-x",
  "repeat-y",
  "border-box",
  "content-box",
  "padding-box",
  "sans-serif",
  "serif",
  "monospace",
  "cursive",
  "fantasy",
  "system-ui",
  "ui-sans-serif",
  "ui-monospace",
  "uppercase",
  "lowercase",
  "capitalize",
  "antialiased",
  "collapse",
  "separate",
  "row",
  "column",
  "wrap",
  "space-between",
  "space-around",
  "space-evenly",
  "stretch",
  "both",
  "red",
  "blue",
  "green",
  "orange",
  "yellow",
  "purple",
  "pink",
  "black",
  "white",
  "gray",
  "grey",
  "cyan",
  "magenta",
  "brown",
  "gold",
  "silver",
  "navy",
  "teal",
  "maroon",
  "olive",
  "lime",
  "aqua",
  "fuchsia",
  "coral",
  "crimson",
  "indigo",
  "violet",
  "tomato",
  "salmon",
  "skyblue",
  "dodgerblue",
  "royalblue",
  "limegreen",
  "forestgreen",
  "seagreen",
  "darkgreen",
  "darkred",
  "darkblue",
  "darkgray",
  "darkgrey",
  "lightgray",
  "lightgrey",
  "dimgray",
  "dimgrey",
  "slategray",
  "slategrey",
  "steelblue",
  "orangered",
  "deeppink",
  "hotpink",
  "turquoise",
  "rebeccapurple",
  "whitesmoke",
  "ivory",
  "beige",
  "tan",
  "khaki",
  "plum",
  "orchid",
  "chocolate",
  "peru",
  "sienna",
  "snow",
]);

const CSS_NUMERIC_TOKEN_RE =
  /^[+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:px|em|rem|%|vh|vw|vmin|vmax|pt|pc|cm|mm|in|ch|ex|deg|rad|grad|turn|s|ms|fr)?$/i;
const CSS_HEX_COLOR_RE = /^#[0-9a-f]{3,8}$/i;
const URL_SEGMENT_RE = /(https?:\/\/\S+)/gi;

function isConsoleCssProp(prop: string): boolean {
  const lower = prop.toLowerCase();
  if (CONSOLE_CSS_PROPS.has(lower)) return true;
  if (lower.startsWith("-webkit-") || lower.startsWith("-moz-")) return true;
  return false;
}

function stripQuotedAndFunctionalCssParts(raw: string): string {
  // Remove quoted strings and balanced CSS function calls like rgb(...), linear-gradient(...), url(...)
  let out = raw.replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g, " ");
  for (let pass = 0; pass < 3; pass += 1) {
    const next = out.replace(
      /\b(?:rgb|rgba|hsl|hsla|hwb|lab|lch|oklab|oklch|color-mix|var|calc|min|max|clamp|url|linear-gradient|radial-gradient|conic-gradient|repeating-linear-gradient|translate|translatex|translatey|scale|rotate|skew|cubic-bezier|drop-shadow)\([^()]*\)/gi,
      " ",
    );
    if (next === out) break;
    out = next;
  }
  return out;
}

function isValidConsoleCssValue(prop: string, rawVal: string): boolean {
  const cleaned = rawVal.replace(/;+\s*$/, "").trim();
  if (!cleaned) return true;
  if (/!important\b/i.test(cleaned)) {
    return isValidConsoleCssValue(prop, cleaned.replace(/!important\b/gi, "").trim());
  }

  const lowerProp = prop.toLowerCase();
  if (lowerProp === "font-family" || lowerProp === "font") {
    const noQuoted = stripQuotedAndFunctionalCssParts(cleaned);
    // Reject obvious non-CSS prose sentences containing colons or URLs
    if (/:\/\//.test(noQuoted) || /[。！？]/.test(noQuoted)) return false;
    const tokens = noQuoted.split(/[\s,/]+/).filter(Boolean);
    return tokens.every(
      (tok) =>
        CSS_NUMERIC_TOKEN_RE.test(tok) ||
        CSS_VALUE_KEYWORDS.has(tok.toLowerCase()) ||
        /^-?[a-z][a-z0-9-]{0,30}$/i.test(tok),
    );
  }

  const stripped = stripQuotedAndFunctionalCssParts(cleaned);
  if (/:\/\//.test(stripped)) return false;
  // Unmatched parentheses indicate truncated/non-CSS text
  if (stripped.includes("(") || stripped.includes(")")) return false;

  const tokens = stripped.split(/[\s,/]+/).filter(Boolean);
  if (tokens.length === 0) return true;
  return tokens.every((tok) => {
    const lower = tok.toLowerCase();
    return (
      CSS_NUMERIC_TOKEN_RE.test(tok) ||
      CSS_HEX_COLOR_RE.test(tok) ||
      CSS_VALUE_KEYWORDS.has(lower)
    );
  });
}

/**
 * Gently strips bare `%c` console styling specifiers and any trailing orphan CSS
 * style argument text (e.g. `"%c百度2027... color:red"` -> `"百度2027..."`).
 * Text without `%c` specifiers is returned verbatim to avoid touching normal logs.
 */
export function stripConsoleStyleSpecifiers(text: string): string {
  if (!text || !text.includes("%c")) return text;

  // Strip `%c` only outside http(s) URLs and never touch escaped `%%c` or percent-encoded UTF-8 sequences like `%c3%a9`
  let specifierCount = 0;
  const parts = text.split(URL_SEGMENT_RE);
  const withoutSpecifiers = parts
    .map((segment, index) => {
      if (index % 2 === 1) return segment;
      return segment.replace(/(%?)%c(?![0-9a-fA-F]%[0-9a-fA-F]{2})/g, (match, escaped: string) => {
        if (escaped === "%") return match;
        specifierCount += 1;
        return "";
      });
    })
    .join("");

  if (specifierCount === 0) return text;

  // Locate candidate CSS property anchors (`prop:`) at start-of-string or after whitespace/semicolon
  const anchors: { prop: string; start: number; valStart: number }[] = [];
  const anchorRe = /(?:^|[\s;])(-?[a-z][a-z-]{1,30})\s*:/gi;
  for (const m of withoutSpecifiers.matchAll(anchorRe)) {
    const prop = m[1];
    if (!isConsoleCssProp(prop)) continue;
    const matchIndex = m.index ?? 0;
    const propOffset = m[0].indexOf(prop);
    anchors.push({
      prop,
      start: matchIndex + propOffset,
      valStart: matchIndex + m[0].length,
    });
  }

  // Walk backwards from the end of the string and peel off contiguous valid CSS declarations
  let cutIndex = withoutSpecifiers.length;
  for (let i = anchors.length - 1; i >= 0; i -= 1) {
    const anchor = anchors[i];
    if (anchor.valStart > cutIndex) continue;
    const valueSlice = withoutSpecifiers.slice(anchor.valStart, cutIndex);
    if (!isValidConsoleCssValue(anchor.prop, valueSlice)) {
      break;
    }
    cutIndex = anchor.start;
  }

  let result = withoutSpecifiers.slice(0, cutIndex);
  // Also strip trailing leftover semicolons/spaces right before stripped CSS tail
  if (cutIndex < withoutSpecifiers.length) {
    result = result.replace(/[\s;]+$/, "");
  }
  return result.trim();
}

export function normalizeBrowserSessionKey(sessionKey?: string | null): string {
  const trimmed = (sessionKey ?? "").trim();
  return trimmed || DEFAULT_BROWSER_SESSION_KEY;
}

export function doesTabBelongToSession(
  tab: { sessionKey?: string | null } | null | undefined,
  expectedSessionKey: string,
): boolean {
  if (!tab?.sessionKey) return true;
  return normalizeBrowserSessionKey(tab.sessionKey) === normalizeBrowserSessionKey(expectedSessionKey);
}

export function doesDevtoolsEventBelongToActiveTab(
  eventTabId: string | null | undefined,
  activeTabId: string,
): boolean {
  if (!activeTabId || !eventTabId) return false;
  return eventTabId === activeTabId;
}

export function redactSensitiveText(raw: string): string {
  return raw.replace(BEARER_TOKEN_RE, "$1[REDACTED]");
}

export function redactSensitiveHeaders(
  headers?: Record<string, string> | null,
): Record<string, string> {
  if (!headers) return {};
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    if (SENSITIVE_HEADER_KEYS.has(key.trim().toLowerCase())) {
      out[key] = "[REDACTED]";
    } else {
      out[key] = redactSensitiveText(String(value ?? ""));
    }
  }
  return out;
}

export function appendConsoleEntry(
  list: readonly BrowserConsoleEntry[],
  incoming: Omit<BrowserConsoleEntry, "repeatCount"> & { repeatCount?: number },
  limit = CONSOLE_BUFFER_LIMIT,
): BrowserConsoleEntry[] {
  const safeLimit = Math.max(1, Math.floor(limit));
  const cleanedText = stripConsoleStyleSpecifiers(incoming.text);
  const last = list.length > 0 ? list[list.length - 1] : undefined;
  const repeatInc = incoming.repeatCount && incoming.repeatCount > 0 ? incoming.repeatCount : 1;

  if (
    last &&
    last.level === incoming.level &&
    last.text === cleanedText &&
    (last.sourceUrl ?? "") === (incoming.sourceUrl ?? "") &&
    (last.lineNumber ?? null) === (incoming.lineNumber ?? null)
  ) {
    const updated: BrowserConsoleEntry = {
      ...last,
      seq: incoming.seq,
      timestampMs: incoming.timestampMs,
      repeatCount: last.repeatCount + repeatInc,
    };
    return [...list.slice(0, -1), updated];
  }

  const next: BrowserConsoleEntry[] = [
    ...list,
    {
      ...incoming,
      text: cleanedText,
      repeatCount: repeatInc,
    },
  ];
  return next.length > safeLimit ? next.slice(next.length - safeLimit) : next;
}

export function upsertNetworkEntry(
  list: readonly BrowserNetworkEntry[],
  incoming: Partial<BrowserNetworkEntry> & { requestId: string },
  limit = NETWORK_BUFFER_LIMIT,
): BrowserNetworkEntry[] {
  const safeLimit = Math.max(1, Math.floor(limit));
  const idx = list.findIndex((item) => item.requestId === incoming.requestId);
  if (idx >= 0) {
    const prev = list[idx];
    const merged: BrowserNetworkEntry = {
      ...prev,
      ...incoming,
      requestHeaders: incoming.requestHeaders
        ? { ...(prev.requestHeaders ?? {}), ...incoming.requestHeaders }
        : prev.requestHeaders,
      responseHeaders: incoming.responseHeaders
        ? { ...(prev.responseHeaders ?? {}), ...incoming.responseHeaders }
        : prev.responseHeaders,
    };
    const copy = list.slice();
    copy[idx] = merged;
    return copy;
  }

  const created: BrowserNetworkEntry = {
    requestId: incoming.requestId,
    method: incoming.method ?? "GET",
    url: incoming.url ?? "",
    resourceType: incoming.resourceType ?? "Other",
    status: incoming.status ?? null,
    statusText: incoming.statusText ?? null,
    failed: incoming.failed ?? false,
    errorText: incoming.errorText ?? null,
    requestHeaders: incoming.requestHeaders,
    responseHeaders: incoming.responseHeaders,
    postData: incoming.postData ?? null,
    encodedDataLength: incoming.encodedDataLength ?? null,
    startedAtMs: incoming.startedAtMs ?? Date.now(),
    durationMs: incoming.durationMs ?? null,
    mimeType: incoming.mimeType ?? null,
    responseBody: incoming.responseBody ?? null,
    responseBodyTruncated: incoming.responseBodyTruncated ?? false,
  };
  const next = [...list, created];
  return next.length > safeLimit ? next.slice(next.length - safeLimit) : next;
}

export function filterConsoleEntries(
  entries: readonly BrowserConsoleEntry[],
  filter: { level: ConsoleLevelFilter; query?: string },
): BrowserConsoleEntry[] {
  const q = (filter.query ?? "").trim().toLowerCase();
  return entries.filter((entry) => {
    if (filter.level === "error" && entry.level !== "error") return false;
    if (filter.level === "warn" && entry.level !== "warn") return false;
    if (
      filter.level === "log" &&
      entry.level !== "log" &&
      entry.level !== "info" &&
      entry.level !== "debug"
    ) {
      return false;
    }
    if (!q) return true;
    return (
      entry.text.toLowerCase().includes(q) ||
      (entry.sourceUrl ?? "").toLowerCase().includes(q) ||
      (entry.stack ?? "").toLowerCase().includes(q)
    );
  });
}

export function isNetworkEntryFailed(entry: Pick<BrowserNetworkEntry, "failed" | "status">): boolean {
  if (entry.failed) return true;
  return typeof entry.status === "number" && entry.status >= 400;
}

export function classifyNetworkKind(resourceType: string): "fetch" | "doc" | "asset" | "other" {
  const norm = resourceType.trim().toLowerCase();
  if (norm === "fetch" || norm === "xhr" || norm === "websocket" || norm === "eventsource") {
    return "fetch";
  }
  if (norm === "document") return "doc";
  if (
    norm === "script" ||
    norm === "stylesheet" ||
    norm === "image" ||
    norm === "font" ||
    norm === "media"
  ) {
    return "asset";
  }
  return "other";
}

export function filterNetworkEntries(
  entries: readonly BrowserNetworkEntry[],
  filter: { kind: NetworkKindFilter; query?: string },
): BrowserNetworkEntry[] {
  const q = (filter.query ?? "").trim().toLowerCase();
  return entries.filter((entry) => {
    if (filter.kind === "failed" && !isNetworkEntryFailed(entry)) return false;
    if (filter.kind === "fetch" && classifyNetworkKind(entry.resourceType) !== "fetch") return false;
    if (filter.kind === "doc" && classifyNetworkKind(entry.resourceType) !== "doc") return false;
    if (filter.kind === "asset" && classifyNetworkKind(entry.resourceType) !== "asset") return false;
    if (!q) return true;
    return (
      entry.url.toLowerCase().includes(q) ||
      entry.method.toLowerCase().includes(q) ||
      String(entry.status ?? "").includes(q) ||
      (entry.errorText ?? "").toLowerCase().includes(q)
    );
  });
}

export function networkStatusTone(
  status?: number | null,
  failed?: boolean,
): "success" | "muted" | "warn" | "danger" {
  if (failed) return "danger";
  if (typeof status !== "number") return "muted";
  if (status >= 500 || status === 0) return "danger";
  if (status >= 400) return "warn";
  if (status >= 200 && status < 300) return "success";
  return "muted";
}

function truncateText(text: string, maxChars = MAX_CITATION_CHARS): string {
  if (text.length <= maxChars) return text;
  const suffix = `\n…(已截断，原长 ${text.length} 字符)`;
  return `${text.slice(0, Math.max(0, maxChars - suffix.length))}${suffix}`;
}

function shortLabelSlice(raw: string, maxLen = 48): string {
  const oneLine = raw.replace(/\s+/g, " ").trim();
  if (oneLine.length <= maxLen) return oneLine;
  return `${oneLine.slice(0, maxLen - 1)}…`;
}

function extractUrlPath(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    return `${parsed.pathname}${parsed.search}` || parsed.href;
  } catch {
    return rawUrl;
  }
}

export function formatConsoleCitation(
  entry: BrowserConsoleEntry,
  pageUrl?: string,
): BrowserDebugCitation {
  const loc = entry.sourceUrl
    ? entry.lineNumber != null
      ? `${entry.sourceUrl}:${entry.lineNumber}${entry.columnNumber != null ? `:${entry.columnNumber}` : ""}`
      : entry.sourceUrl
    : "";
  const lines: string[] = [
    `# Browser Console [${entry.level.toUpperCase()}]${entry.repeatCount > 1 ? ` (x${entry.repeatCount})` : ""}`,
  ];
  if (pageUrl) lines.push(`Page: ${pageUrl}`);
  if (loc) lines.push(`Source: ${loc}`);
  lines.push(`Time: ${new Date(entry.timestampMs).toISOString()}`);
  lines.push("");
  lines.push(redactSensitiveText(entry.text));
  if (entry.stack) {
    lines.push("");
    lines.push("Stack:");
    lines.push(redactSensitiveText(entry.stack));
  }
  return {
    kind: "console",
    label: `Console [${entry.level}] ${shortLabelSlice(entry.text, 44)}`,
    markdownBody: truncateText(lines.join("\n")),
  };
}

export function formatNetworkCitation(
  entry: BrowserNetworkEntry,
  pageUrl?: string,
): BrowserDebugCitation {
  const statusLabel = entry.failed
    ? `FAILED${entry.errorText ? ` (${entry.errorText})` : ""}`
    : entry.status != null
      ? `${entry.status}${entry.statusText ? ` ${entry.statusText}` : ""}`
      : "PENDING";

  const lines: string[] = [
    `# Browser Network [${statusLabel}] ${entry.method.toUpperCase()} ${entry.url}`,
  ];
  if (pageUrl) lines.push(`Page: ${pageUrl}`);
  if (entry.durationMs != null) lines.push(`Duration: ${Math.round(entry.durationMs)} ms`);
  if (entry.mimeType) lines.push(`MIME: ${entry.mimeType}`);

  const reqHeaders = redactSensitiveHeaders(entry.requestHeaders);
  if (Object.keys(reqHeaders).length > 0) {
    lines.push("", "Request Headers:");
    for (const [k, v] of Object.entries(reqHeaders)) {
      lines.push(`  ${k}: ${v}`);
    }
  }

  if (entry.postData) {
    lines.push("", "Request Payload:", redactSensitiveText(entry.postData));
  }

  const resHeaders = redactSensitiveHeaders(entry.responseHeaders);
  if (Object.keys(resHeaders).length > 0) {
    lines.push("", "Response Headers:");
    for (const [k, v] of Object.entries(resHeaders)) {
      lines.push(`  ${k}: ${v}`);
    }
  }

  if (entry.responseBody) {
    lines.push(
      "",
      entry.responseBodyTruncated ? "Response Body (truncated):" : "Response Body:",
      redactSensitiveText(entry.responseBody),
    );
  }

  const shortStatus = entry.failed ? "ERR" : String(entry.status ?? "…");
  return {
    kind: "network",
    label: `Network [${shortStatus}] ${entry.method.toUpperCase()} ${shortLabelSlice(extractUrlPath(entry.url), 36)}`,
    markdownBody: truncateText(lines.join("\n")),
  };
}

export function formatRecentErrorsCitation(
  consoleEntries: readonly BrowserConsoleEntry[],
  networkEntries: readonly BrowserNetworkEntry[],
  pageUrl?: string,
): BrowserDebugCitation | null {
  const errors = consoleEntries.filter((e) => e.level === "error").slice(-10);
  const failedReqs = networkEntries.filter((e) => isNetworkEntryFailed(e)).slice(-10);
  if (errors.length === 0 && failedReqs.length === 0) return null;

  const lines: string[] = ["# Browser Recent Errors Summary"];
  if (pageUrl) lines.push(`Page: ${pageUrl}`);

  if (errors.length > 0) {
    lines.push("", `## Console Errors (${errors.length})`);
    for (const err of errors) {
      const loc = err.sourceUrl
        ? ` (${err.sourceUrl}${err.lineNumber != null ? `:${err.lineNumber}` : ""})`
        : "";
      lines.push(
        `- ${redactSensitiveText(err.text)}${err.repeatCount > 1 ? ` [x${err.repeatCount}]` : ""}${loc}`,
      );
    }
  }

  if (failedReqs.length > 0) {
    lines.push("", `## Failed Network Requests (${failedReqs.length})`);
    for (const req of failedReqs) {
      const status = req.failed ? `FAILED ${req.errorText ?? ""}`.trim() : String(req.status ?? "");
      lines.push(`- [${status}] ${req.method.toUpperCase()} ${req.url}`);
    }
  }

  return {
    kind: "console-batch",
    label: `Browser 近期报错 (${errors.length} 控制台 / ${failedReqs.length} 网络)`,
    markdownBody: truncateText(lines.join("\n")),
  };
}

export function formatElementCitation(picked: BrowserPickedElement): BrowserDebugCitation {
  const tag = (picked.tagName || "element").trim().toLowerCase();
  const selector = (picked.selector || tag).trim();
  const id = (picked.id ?? "").trim();
  const classes = Array.isArray(picked.classes)
    ? picked.classes.map((c) => c.trim()).filter(Boolean)
    : [];
  const text = picked.text ? redactSensitiveText(picked.text).replace(/\s+/g, " ").trim() : "";
  const htmlSnippet = picked.htmlSnippet ? redactSensitiveText(picked.htmlSnippet).trim() : "";
  const url = (picked.url ?? "").trim();
  const title = (picked.title ?? "").trim();
  const rect = picked.rect;

  const tagSignature = `<${tag}${id ? `#${id}` : classes.length > 0 ? `.${classes[0]}` : ""}>`;
  const labelTarget = text
    ? `${tagSignature} "${shortLabelSlice(text, 24)}"`
    : shortLabelSlice(selector, 40);

  const lines: string[] = ["# 页面元素引用"];
  if (url || title) {
    lines.push(`- 页面：${title && url ? `${title} (${url})` : url || title}`);
  }
  lines.push(`- 选择器：\`${selector}\``);

  const tagMetaParts = [`<${tag}>`];
  if (id) tagMetaParts.push(`#${id}`);
  if (classes.length > 0) tagMetaParts.push(classes.map((c) => `.${c}`).join(""));
  lines.push(`- 标签：${tagMetaParts.join(" ")}`);

  if (
    rect &&
    Number.isFinite(rect.x) &&
    Number.isFinite(rect.y) &&
    Number.isFinite(rect.width) &&
    Number.isFinite(rect.height)
  ) {
    lines.push(
      `- 位置尺寸：(${Math.round(rect.x)}, ${Math.round(rect.y)}) · ${Math.round(rect.width)}×${Math.round(rect.height)}`,
    );
  }
  if (text) {
    lines.push(`- 文本内容：${text}`);
  }
  if (htmlSnippet) {
    const fence = htmlSnippet.includes("```") ? "````" : "```";
    lines.push("", `${fence}html`, htmlSnippet, fence);
  }

  return {
    kind: "element",
    label: `页面元素 ${shortLabelSlice(labelTarget, 48)}`,
    markdownBody: truncateText(lines.join("\n")),
  };
}

export function shouldShowBrowserErrorBanner(params: {
  devtoolsOpen: boolean;
  totalErrors: number;
  dismissedAtCount: number;
  hasActiveTab: boolean;
}): boolean {
  if (!params.hasActiveTab) return false;
  if (params.devtoolsOpen) return false;
  if (!Number.isFinite(params.totalErrors) || params.totalErrors <= 0) return false;
  const dismissed = Number.isFinite(params.dismissedAtCount) ? params.dismissedAtCount : 0;
  return params.totalErrors > dismissed;
}
