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
  kind: "console" | "network" | "console-batch";
  label: string;
  markdownBody: string;
};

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
  const last = list.length > 0 ? list[list.length - 1] : undefined;
  const repeatInc = incoming.repeatCount && incoming.repeatCount > 0 ? incoming.repeatCount : 1;

  if (
    last &&
    last.level === incoming.level &&
    last.text === incoming.text &&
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
