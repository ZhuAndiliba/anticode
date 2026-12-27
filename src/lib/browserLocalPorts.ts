export type DetectedLocalServer = {
  url: string;
  port: number;
  label?: string;
  source: "terminal" | "task";
  detectedAtMs: number;
};

export const MAX_DETECTED_LOCAL_SERVERS = 8;
export const MAX_RECENT_BROWSER_URLS = 8;

const RECENT_URLS_STORAGE_PREFIX = "ag-browser-recent-urls:";

// Strip OSC (e.g. OSC 8 hyperlinks), CSI color/cursor codes, and 2-byte ESC sequences.
const ANSI_OSC_RE = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
const ANSI_CSI_RE = /\x1b\[[0-?]*[ -/]*[@-~]/g;
const ANSI_SINGLE_RE = /\x1b[@-Z\\-_]/g;

const LOCAL_SERVER_URL_RE =
  /https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]):(\d+)(?![0-9A-Za-z_-])(?:[/?#][^\s"'<>)\]}`,;]*)?/gi;

const TRAILING_PUNCT_RE = /[.,;:!?]+$/;

const FRAMEWORK_PATTERNS: ReadonlyArray<{ label: string; pattern: RegExp }> = [
  { label: "Next.js", pattern: /\bnext\.?js\b|▲\s*next\b/i },
  { label: "Nuxt", pattern: /\bnuxt\b/i },
  { label: "Astro", pattern: /\bastro\b/i },
  { label: "Tauri", pattern: /\btauri\b/i },
  { label: "Vite", pattern: /\bvite\b/i },
  { label: "Webpack", pattern: /\bwebpack(?:-dev-server)?\b/i },
  { label: "FastAPI", pattern: /\bfastapi\b|\buvicorn\b/i },
  { label: "Django", pattern: /\bdjango\b|starting development server at/i },
  { label: "Flask", pattern: /\bflask\b|\bwerkzeug\b/i },
];

const LOCAL_LABEL_RE = /\blocal\s*:|\blocal\b/i;

function stripAnsiCodes(text: string): string {
  if (!text || !text.includes("\x1b")) return text;
  return text
    .replace(ANSI_OSC_RE, "")
    .replace(ANSI_CSI_RE, "")
    .replace(ANSI_SINGLE_RE, "");
}

function isValidPort(port: number): boolean {
  return Number.isInteger(port) && port > 0 && port <= 65535;
}

function labelRank(label?: string): number {
  const trimmed = (label ?? "").trim();
  if (!trimmed) return 0;
  if (trimmed.toLowerCase() === "local") return 1;
  return 2;
}

function pickBetterLabel(existing?: string, incoming?: string): string | undefined {
  const inc = (incoming ?? "").trim() || undefined;
  const cur = (existing ?? "").trim() || undefined;
  if (!inc) return cur;
  if (!cur) return inc;
  return labelRank(inc) >= labelRank(cur) ? inc : cur;
}

function detectFrameworkLabel(cleanText: string, matchStart: number, matchEnd: number): string | undefined {
  const windowStart = Math.max(0, matchStart - 240);
  const windowEnd = Math.min(cleanText.length, matchEnd + 120);
  const nearby = cleanText.slice(windowStart, windowEnd);

  for (const { label, pattern } of FRAMEWORK_PATTERNS) {
    if (pattern.test(nearby)) return label;
  }
  for (const { label, pattern } of FRAMEWORK_PATTERNS) {
    if (pattern.test(cleanText)) return label;
  }
  if (LOCAL_LABEL_RE.test(nearby)) {
    return "Local";
  }
  return undefined;
}

function normalizeExtractedLocalUrl(candidate: string, port: number): string | null {
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    const rawHost = parsed.hostname.toLowerCase();
    const host =
      rawHost === "0.0.0.0" || rawHost === "::1" || rawHost === "[::1]"
        ? "localhost"
        : rawHost;
    if (host !== "localhost" && host !== "127.0.0.1") return null;
    const suffix =
      parsed.pathname === "/" && !parsed.search && !parsed.hash
        ? ""
        : `${parsed.pathname}${parsed.search}${parsed.hash}`;
    return `${parsed.protocol}//${host}:${port}${suffix}`;
  } catch {
    return null;
  }
}

export function extractLocalServerUrls(
  text: string,
): Array<{ url: string; port: number; label?: string }> {
  if (!text) return [];
  const clean = stripAnsiCodes(text);
  const byPort = new Map<number, { url: string; port: number; label?: string }>();

  for (const match of clean.matchAll(LOCAL_SERVER_URL_RE)) {
    const rawMatch = match[0];
    const rawPort = match[1];
    if (!rawPort || rawPort.length > 5) continue;
    const port = Number.parseInt(rawPort, 10);
    if (!isValidPort(port)) continue;

    const candidate = rawMatch.replace(TRAILING_PUNCT_RE, "");
    const normalizedUrl = normalizeExtractedLocalUrl(candidate, port);
    if (!normalizedUrl) continue;

    const start = match.index ?? 0;
    const label = detectFrameworkLabel(clean, start, start + rawMatch.length);
    const existing = byPort.get(port);
    if (existing) {
      const mergedLabel = pickBetterLabel(existing.label, label);
      byPort.set(port, {
        url: existing.url,
        port,
        ...(mergedLabel ? { label: mergedLabel } : {}),
      });
    } else {
      byPort.set(port, {
        url: normalizedUrl,
        port,
        ...(label ? { label } : {}),
      });
    }
  }

  return Array.from(byPort.values());
}

export function mergeDetectedLocalServers(
  prev: readonly DetectedLocalServer[],
  incoming: ReadonlyArray<{ url: string; port: number; label?: string }>,
  source: "terminal" | "task",
  nowMs?: number,
): DetectedLocalServer[] {
  const ts = typeof nowMs === "number" && Number.isFinite(nowMs) ? nowMs : Date.now();
  const byPort = new Map<number, { item: DetectedLocalServer; order: number }>();
  let orderSeq = 0;

  for (const item of prev) {
    if (!isValidPort(item.port) || !item.url) continue;
    byPort.set(item.port, {
      item: { ...item },
      order: orderSeq++,
    });
  }

  for (const inc of incoming) {
    if (!isValidPort(inc.port) || !inc.url) continue;
    const existing = byPort.get(inc.port)?.item;
    const mergedLabel = pickBetterLabel(existing?.label, inc.label);
    const merged: DetectedLocalServer = {
      url: inc.url,
      port: inc.port,
      ...(mergedLabel ? { label: mergedLabel } : {}),
      source,
      detectedAtMs: existing ? Math.max(existing.detectedAtMs, ts) : ts,
    };
    byPort.set(inc.port, {
      item: merged,
      order: orderSeq++,
    });
  }

  return Array.from(byPort.values())
    .sort((a, b) => {
      if (b.item.detectedAtMs !== a.item.detectedAtMs) {
        return b.item.detectedAtMs - a.item.detectedAtMs;
      }
      return b.order - a.order;
    })
    .slice(0, MAX_DETECTED_LOCAL_SERVERS)
    .map((entry) => entry.item);
}

export function isLocalLoopbackUrl(rawUrl: string): boolean {
  const trimmed = (rawUrl ?? "").trim();
  if (!trimmed) return false;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return false;
    }
    const host = parsed.hostname.toLowerCase();
    return (
      host === "localhost" ||
      host === "127.0.0.1" ||
      host === "::1" ||
      host === "[::1]" ||
      host === "0.0.0.0"
    );
  } catch {
    return false;
  }
}

function normalizeRecentBrowserUrl(rawUrl: string): { display: string; canonical: string } | null {
  const trimmed = (rawUrl ?? "").trim();
  if (!trimmed || trimmed.toLowerCase() === "about:blank") return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return null;
    }
    return {
      display: trimmed,
      canonical: parsed.href,
    };
  } catch {
    return null;
  }
}

function recentUrlsStorageKey(scopeKey: string): string {
  const cleanScope = (scopeKey ?? "").trim() || "default";
  return `${RECENT_URLS_STORAGE_PREFIX}${cleanScope}`;
}

function getSafeLocalStorage(): Storage | null {
  try {
    if (typeof globalThis === "undefined" || !("localStorage" in globalThis)) {
      return null;
    }
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

export function loadRecentBrowserUrls(scopeKey: string): string[] {
  const storage = getSafeLocalStorage();
  if (!storage) return [];
  try {
    const raw = storage.getItem(recentUrlsStorageKey(scopeKey));
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const out: string[] = [];
    const seen = new Set<string>();
    for (const entry of parsed) {
      if (typeof entry !== "string") continue;
      const norm = normalizeRecentBrowserUrl(entry);
      if (!norm || seen.has(norm.canonical)) continue;
      seen.add(norm.canonical);
      out.push(norm.display);
      if (out.length >= MAX_RECENT_BROWSER_URLS) break;
    }
    return out;
  } catch {
    return [];
  }
}

export function recordRecentBrowserUrl(scopeKey: string, rawUrl: string): string[] {
  const prev = loadRecentBrowserUrls(scopeKey);
  const norm = normalizeRecentBrowserUrl(rawUrl);
  if (!norm) return prev;

  const next: string[] = [norm.display];
  const seen = new Set<string>([norm.canonical]);
  for (const item of prev) {
    const itemNorm = normalizeRecentBrowserUrl(item);
    if (!itemNorm || seen.has(itemNorm.canonical)) continue;
    seen.add(itemNorm.canonical);
    next.push(itemNorm.display);
    if (next.length >= MAX_RECENT_BROWSER_URLS) break;
  }

  const storage = getSafeLocalStorage();
  if (storage) {
    try {
      storage.setItem(recentUrlsStorageKey(scopeKey), JSON.stringify(next));
    } catch {
      // Ignore storage quota or security restrictions
    }
  }
  return next;
}
