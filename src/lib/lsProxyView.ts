export type LsProxyMode = "system" | "direct" | "custom";

export type LsProxyConfig = {
  mode: LsProxyMode;
  url?: string;
  noProxy?: string;
};

export type LsProxyRuntimeState = {
  mode: LsProxyMode;
  displayUrl?: string;
  noProxy?: string;
  fingerprint: string;
};

export const DEFAULT_LS_PROXY_CONFIG: LsProxyConfig = {
  mode: "system",
  url: "",
  noProxy: "",
};

const VALID_PROXY_PROTOCOLS = new Set(["http:", "https:", "socks5:", "socks5h:"]);

export function normalizeLsProxyMode(raw?: string | null): LsProxyMode {
  switch ((raw ?? "").trim().toLowerCase()) {
    case "direct":
      return "direct";
    case "custom":
      return "custom";
    default:
      return "system";
  }
}

export function normalizeNoProxyList(raw?: string | null): string {
  const cleaned = (raw ?? "").trim();
  if (!cleaned || /[\u0000-\u001f\u007f]/.test(cleaned)) {
    return "";
  }
  const limited = cleaned.slice(0, 1024);
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of limited.split(/[\s,]+/)) {
    const item = part.trim();
    if (!item) continue;
    const key = item.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      out.push(item);
    }
  }
  return out.join(",");
}

export function validateLsProxyUrl(raw: string): {
  valid: boolean;
  trimmed: string;
  reason?: "empty" | "whitespace" | "tooLong" | "invalidProtocol" | "missingHost";
} {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) {
    return { valid: false, trimmed: "", reason: "empty" };
  }
  if (/[\s\u0000-\u001f\u007f]/.test(trimmed)) {
    return { valid: false, trimmed, reason: "whitespace" };
  }
  if (trimmed.length > 512) {
    return { valid: false, trimmed, reason: "tooLong" };
  }
  try {
    const parsed = new URL(trimmed);
    if (!VALID_PROXY_PROTOCOLS.has(parsed.protocol)) {
      return { valid: false, trimmed, reason: "invalidProtocol" };
    }
    if (!parsed.hostname || !parsed.hostname.trim()) {
      return { valid: false, trimmed, reason: "missingHost" };
    }
    return { valid: true, trimmed };
  } catch {
    return { valid: false, trimmed, reason: "invalidProtocol" };
  }
}

export function normalizeLsProxyConfig(raw?: Partial<LsProxyConfig> | null): LsProxyConfig {
  const mode = normalizeLsProxyMode(raw?.mode);
  const rawUrl = typeof raw?.url === "string" ? raw.url.trim() : "";
  const url = /[\u0000-\u001f\u007f]/.test(rawUrl) ? "" : rawUrl.slice(0, 512);
  const noProxy = normalizeNoProxyList(raw?.noProxy);
  return { mode, url, noProxy };
}

export function normalizeHostLsProxies(
  raw?: Record<string, Partial<LsProxyConfig>> | null,
): Record<string, LsProxyConfig> {
  const out: Record<string, LsProxyConfig> = {};
  if (!raw || typeof raw !== "object") return out;
  for (const [k, v] of Object.entries(raw)) {
    const key = k.trim();
    if (!key) continue;
    const normalized = normalizeLsProxyConfig(v);
    if (normalized.mode === "system" && !normalized.url && !normalized.noProxy) {
      continue;
    }
    out[key] = normalized;
  }
  return out;
}

export function hostLsProxyConfig(
  settings: { hostLsProxies?: Record<string, LsProxyConfig> },
  hostAlias: string,
): LsProxyConfig {
  return normalizeLsProxyConfig(settings.hostLsProxies?.[hostAlias]);
}

export function effectiveLsProxyConfig(cfg?: Partial<LsProxyConfig> | null): LsProxyConfig {
  const norm = normalizeLsProxyConfig(cfg);
  if (norm.mode === "system") {
    return { mode: "system", url: "", noProxy: "" };
  }
  if (norm.mode === "direct") {
    return { mode: "direct", url: "", noProxy: "" };
  }
  const check = validateLsProxyUrl(norm.url ?? "");
  if (!check.valid) {
    return { mode: "system", url: "", noProxy: "" };
  }
  return {
    mode: "custom",
    url: check.trimmed,
    noProxy: norm.noProxy,
  };
}

function fnv1a64Hex(input: string): string {
  const bytes = new TextEncoder().encode(input);
  let hash = 0xcbf29ce484222325n;
  const prime = 0x100000001b3n;
  const mask = 0xffffffffffffffffn;
  for (const byte of bytes) {
    hash = ((hash ^ BigInt(byte)) * prime) & mask;
  }
  return hash.toString(16).padStart(16, "0");
}

export function computeLsProxyFingerprint(cfg?: Partial<LsProxyConfig> | null): string {
  const eff = effectiveLsProxyConfig(cfg);
  const canonical =
    eff.mode === "system"
      ? "system"
      : eff.mode === "direct"
        ? "direct"
        : `custom\n${eff.url}\n${eff.noProxy}`;
  return fnv1a64Hex(canonical);
}

export function isLsProxyPendingRestart(
  phase: string | undefined,
  runningProxy: LsProxyRuntimeState | undefined,
  configuredProxy: LsProxyConfig,
): boolean {
  if (!phase || phase === "offline" || phase === "connecting") return false;
  if (!runningProxy?.fingerprint) return false;
  return runningProxy.fingerprint !== computeLsProxyFingerprint(configuredProxy);
}

export function redactProxyUrl(raw?: string | null): string {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) return "";
  try {
    const parsed = new URL(trimmed);
    if (parsed.password) {
      parsed.password = "***";
      let rendered = parsed.toString();
      if (!trimmed.endsWith("/") && rendered.endsWith("/")) {
        rendered = rendered.slice(0, -1);
      }
      return rendered;
    }
    return trimmed;
  } catch {
    const schemeIdx = trimmed.indexOf("://");
    if (schemeIdx > 0) {
      const scheme = trimmed.slice(0, schemeIdx);
      const rest = trimmed.slice(schemeIdx + 3);
      const atIdx = rest.lastIndexOf("@");
      if (atIdx >= 0) {
        const userinfo = rest.slice(0, atIdx);
        const hostPart = rest.slice(atIdx + 1);
        const colonIdx = userinfo.indexOf(":");
        if (colonIdx >= 0) {
          return `${scheme}://${userinfo.slice(0, colonIdx)}:***@${hostPart}`;
        }
        return `${scheme}://***@${hostPart}`;
      }
    }
    return trimmed;
  }
}

export function isLoopbackProxyUrl(raw?: string | null): boolean {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) return false;
  try {
    const host = new URL(trimmed).hostname.replace(/^\[|\]$/g, "").toLowerCase();
    return host === "127.0.0.1" || host === "localhost" || host === "::1";
  } catch {
    return false;
  }
}

export function redactSettingsForExport<
  T extends {
    browserDownloadProxy?: string;
    hostLsProxies?: Record<string, LsProxyConfig>;
  },
>(settings: T): T {
  const nextHostProxies: Record<string, LsProxyConfig> = {};
  for (const [host, cfg] of Object.entries(settings.hostLsProxies ?? {})) {
    const normalized = normalizeLsProxyConfig(cfg);
    nextHostProxies[host] = {
      ...normalized,
      url: redactProxyUrl(normalized.url),
    };
  }
  return {
    ...settings,
    browserDownloadProxy: redactProxyUrl(settings.browserDownloadProxy),
    hostLsProxies: nextHostProxies,
  };
}
