import type { QuotaPoolItem, UserQuotaSummary } from "../types";
import { usageOverviewLibText as zh } from "../locales/zh-CN";

export type UsageRequestEvent = {
  id: string;
  conversationId: string;
  timestampMs: number | null;
  model: string;
  role: string;
  kind?: "compaction" | "checkpoint" | string | null;
  inputTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  cacheHitPercent: number | null;
  thinkingTokens: number;
  responseTokens: number;
  ttftMs: number | null;
  streamingMs: number | null;
  durationMs: number | null;
  effectiveGenMs: number | null;
  tps: number | null;
  e2eTps: number | null;
  error: string;
  status: "success" | "error" | "recorded" | string;
  retries: number;
  retryErrors: string[];
};

export type PricedUsageRequest = UsageRequestEvent & {
  costUsd: number | null;
};

export type UsageDayBucket = {
  date: string;
  requests: number;
  tokens: number;
};

export type UsageDashboardData = {
  requests: UsageRequestEvent[];
  errors: UsageRequestEvent[];
  totalRequests: number;
  totalErrors: number;
  days: UsageDayBucket[];
  scannedFiles: number;
  degraded: boolean;
  degradedReason?: string | null;
  dataDir: string;
  updatedAtMs: number;
};

export type ModelPriceRate = {
  model: string;
  input: number;
  cache: number;
  output: number;
  cacheWrite?: number;
  cacheWriteTtl?: string;
  until?: string;
  next?: { input: number; cache: number; output: number };
  source: string;
  verifiedAt: string;
};

export type DateRangePreset =
  | "weeklyQuota"
  | "today"
  | "24h"
  | "yesterday"
  | "week"
  | "month"
  | "30d"
  | "all"
  | "custom";

export type WeeklyPoolWindow = {
  key: string;
  label: string;
  bucketId: string;
  remainingFraction: number | null;
  resetTimeMs: number | null;
  startMs: number;
  state: "active" | "expired" | "unstarted" | "unknown";
};

export type ResolvedDateRange = {
  start: number;
  end: number;
  status?: "active" | "unstarted" | "fallback";
  resetTimeMs?: number | null;
  pools?: WeeklyPoolWindow[];
  activePools?: WeeklyPoolWindow[];
  match?: (request: PricedUsageRequest) => boolean;
};

export type SparkPoint = {
  tokens: number;
  requests: number;
  cost: number;
};

export type ModelSummaryRow = {
  id: string;
  requests: number;
  success: number;
  errors: number;
  tokens: number;
  inputTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  cacheHitPercent: number | null;
  cost: number | null;
  priced: number;
  avgTtftMs: number | null;
  avgTps: number | null;
  peakTps: number | null;
  efforts: string[];
};

export type OverviewSummary = {
  requests: PricedUsageRequest[];
  tokens: number;
  inputTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  cacheHitPercent: number | null;
  cost: number | null;
  priced: number;
  success: number;
  errors: number;
  retries: number;
  points: SparkPoint[];
  models: ModelSummaryRow[];
};

export type CacheAnomalyCause =
  | "prefix_drop"
  | "missed"
  | "ttl_expired"
  | "model_switch"
  | "compacted";

export type CacheAnomaly = {
  kind: "cleared" | "dropped" | "missed";
  cause: CacheAnomalyCause;
  gapMs: number;
  prevHit: number;
  curHit: number;
  prevCache: number;
  curCache: number;
  prevTotalIn: number;
  curTotalIn: number;
  prevModel?: string;
  curModel?: string;
  effWindowMs?: number;
};

export type WeeklyPoolEstimate = {
  key: string;
  label: string;
  bucketId: string;
  remainingFraction: number | null;
  usedFraction: number | null;
  cycleCostUsd: number;
  estimateUsd: number | null;
  remainingUsd: number | null;
  resetTimeMs: number | null;
};

export type SubscriptionPlanInfo = {
  family: "ultra" | "pro" | "plus" | "team" | "free" | "unknown";
  multiplier: number | null;
  style: string;
  label: string;
};

const DAY_MS = 86_400_000;
const WEEKLY_DURATION_MS = 7 * DAY_MS;
const GEMINI_SOURCE = "https://aistudio.google.com/docs/pricing";
const PARTNER_SOURCE = "https://cloud.google.com/model-garden/partner-models/pricing";
export const PRICING_VERIFIED_AT = "2026-11-19";
export const USD_TO_CNY_RATE = 7.25;

// Official Standard API prices, USD per million tokens. Output includes thinking.
export const OFFICIAL_PRICING_RATES: readonly ModelPriceRate[] = [
  ...[
    { model: "gemini-4-carbon", input: 2, cache: 0.1, output: 10, until: "2026-12-01", next: { input: 4, cache: 0.2, output: 20 } },
    { model: "gemini-4-argon", input: 2, cache: 0.1, output: 10, until: "2026-12-01", next: { input: 4, cache: 0.2, output: 20 } },
    { model: "gemini-4-neon", input: 3, cache: 0.15, output: 15 },
    { model: "gemini-4-hydrogen", input: 1.5, cache: 0.075, output: 7.5 },
    { model: "gemini-4-helix", input: 0.3, cache: 0.015, output: 2.5 },
    { model: "gemini-3.8-flash-low", input: 0.3, cache: 0.03, output: 2.5 },
    { model: "gemini-3.8-flash", input: 0.75, cache: 0.075, output: 3.75, until: "2027-01-01", next: { input: 1.5, cache: 0.15, output: 7.5 } },
    { model: "gemini-3.7-flash-low", input: 0.3, cache: 0.03, output: 2.5 },
    { model: "gemini-3.7-flash", input: 0.75, cache: 0.075, output: 3.75, until: "2027-01-01", next: { input: 1.5, cache: 0.15, output: 7.5 } },
    { model: "gemini-3.6-flash-low", input: 0.3, cache: 0.03, output: 2.5 },
    { model: "gemini-3.6-flash", input: 0.75, cache: 0.075, output: 3.75, until: "2027-01-01", next: { input: 1.5, cache: 0.15, output: 7.5 } },
    { model: "gemini-3.5-flash-extra-low", input: 0.3, cache: 0.03, output: 2.5 },
    { model: "gemini-3.5-flash-lite", input: 0.3, cache: 0.03, output: 2.5 },
    { model: "gemini-3.5-flash", input: 1.5, cache: 0.15, output: 9 },
    { model: "gemini-3.1-pro", input: 2, cache: 0.2, output: 12 },
    { model: "gemini-3.1-flash-lite", input: 0.25, cache: 0.025, output: 1.5 },
    { model: "gemini-3.1-flash-image", input: 0.5, cache: 0.05, output: 3 },
    { model: "gemini-for-google-3.1-flash", input: 0.5, cache: 0.05, output: 3 },
    { model: "gemini-3-flash", input: 0.5, cache: 0.05, output: 3 },
    { model: "gemini-3-pro-image", input: 2, cache: 0.2, output: 12 },
    { model: "gemini-2.5-pro", input: 1.25, cache: 0.125, output: 10 },
    { model: "gemini-2.5-flash-lite", input: 0.1, cache: 0.01, output: 0.4 },
    { model: "gemini-2.5-flash", input: 0.3, cache: 0.03, output: 2.5 },
  ].map((r) => ({ ...r, source: GEMINI_SOURCE, verifiedAt: PRICING_VERIFIED_AT })),
  ...[
    { model: "claude-fable-5-2", input: 8, output: 40, cache: 0.2 },
    { model: "claude-fable-5-1", input: 10, output: 50, cache: 0.25 },
    { model: "claude-fable-5", input: 10, output: 50, cache: 1 },
    { model: "claude-opus-5-5", input: 4, output: 20, cache: 0.2, cacheWrite: 5, cacheWriteTtl: "5m" },
    { model: "claude-opus-5", input: 5, output: 25, cache: 0.5, cacheWrite: 6.25, cacheWriteTtl: "5m" },
    { model: "claude-opus-4-8", input: 5, output: 25, cache: 0.5 },
    { model: "claude-opus-4-7", input: 5, output: 25, cache: 0.5 },
    { model: "claude-opus-4-6", input: 5, output: 25, cache: 0.5 },
    { model: "claude-opus-4-5", input: 5, output: 25, cache: 0.5 },
    { model: "claude-sonnet-5-5", input: 2, output: 10, cache: 0.1, cacheWrite: 2.5, cacheWriteTtl: "5m" },
    { model: "claude-sonnet-5", input: 2, output: 10, cache: 0.2, cacheWrite: 2.5, cacheWriteTtl: "5m" },
    { model: "claude-sonnet-4-6", input: 3, output: 15, cache: 0.3 },
    { model: "claude-sonnet-4-5", input: 3, output: 15, cache: 0.3 },
    { model: "claude-haiku-5-5", input: 0.1, output: 0.5, cache: 0.01 },
    { model: "claude-haiku-4-5", input: 1, output: 5, cache: 0.1 },
    { model: "gpt-6-astra", input: 10, output: 50, cache: 1 },
    { model: "gpt-6.1-sol", input: 2, output: 10, cache: 0.1 },
    { model: "gpt-6.1-terra", input: 1, output: 5, cache: 0.05 },
    { model: "gpt-6-sol", input: 2, output: 10, cache: 0.2 },
    { model: "gpt-6-luna", input: 0.1, output: 0.5, cache: 0.01 },
    { model: "gpt-5.6-terra", input: 2, output: 12, cache: 0.2 },
    { model: "gpt-5.6-luna", input: 0.2, output: 1.2, cache: 0.02 },
    { model: "gpt-5.6", input: 4, output: 20, cache: 0.4 },
    { model: "gpt-5.5", input: 5, output: 30, cache: 0.5 },
    { model: "gpt-5.4-mini", input: 0.75, output: 4.5, cache: 0.075 },
    { model: "gpt-5.4-nano", input: 0.2, output: 1.25, cache: 0.02 },
    { model: "gpt-5.4", input: 2.5, output: 15, cache: 0.25 },
    { model: "gpt-5.3-codex", input: 1.75, output: 14, cache: 0.175 },
    { model: "gpt-5.2", input: 1.75, output: 14, cache: 0.175 },
    { model: "gpt-5.1", input: 1.25, output: 10, cache: 0.125 },
    { model: "gpt-5-mini", input: 0.25, output: 2, cache: 0.025 },
    { model: "gpt-5-nano", input: 0.05, output: 0.4, cache: 0.005 },
    { model: "gpt-5", input: 1.25, output: 10, cache: 0.125 },
    { model: "gpt-4.1-mini", input: 0.4, output: 1.6, cache: 0.1 },
    { model: "gpt-4.1", input: 2, output: 8, cache: 0.5 },
    { model: "gpt-4o-mini", input: 0.15, output: 0.6, cache: 0.075 },
    { model: "gpt-4o", input: 2.5, output: 10, cache: 1.25 },
    { model: "o4-mini", input: 1.1, output: 4.4, cache: 0.275 },
    { model: "o3-mini", input: 1.1, output: 4.4, cache: 0.55 },
    { model: "o3", input: 2, output: 8, cache: 0.5 },
    { model: "gpt-oss-120b", input: 0.8, output: 2.4, cache: 0.1 },
  ].map((r) => ({ ...r, source: PARTNER_SOURCE, verifiedAt: PRICING_VERIFIED_AT })),
];

export function modelKey(label = ""): string {
  return String(label || "")
    .toLowerCase()
    .replace(/\([^)]*\)/g, "")
    .trim()
    .replace(/\s+/g, "-")
    .replace(/(claude-(?:opus|sonnet|haiku|fable)-\d+)\.(\d+)/, "$1-$2");
}

export function modelIdentity(label = ""): { id: string; effort: string } {
  const raw = String(label || "").trim();
  const effort = raw.match(
    /\((low|medium|high|xhigh|extra\s+high|max|minimal|thinking)\)|[-_\s](low|medium|high|xhigh|extra\s+high|max|minimal)$/i,
  );
  const depth = (effort?.[1] || effort?.[2] || "")
    .toLowerCase()
    .replace(/^extra\s+high$/, "xhigh");
  const stripped = raw
    .replace(/(?:\s*\((?:low|medium|high|xhigh|extra\s+high|max|minimal|thinking)\))+$/i, "")
    .trim();
  const orch = stripped.match(/^orchestrator(?:\s*\(([^)]+)\)|\s+(.+))?$/i);
  if (orch) {
    const tail = (orch[1] || orch[2] || "")
      .replace(/\([^)]*\)/g, "")
      .replace(/\s+(low|medium|high|xhigh|extra\s+high|max|minimal|thinking)$/i, "")
      .trim()
      .toLowerCase();
    if (/claude/i.test(tail)) {
      const norm = tail
        .replace(/\s+/g, "-")
        .replace(/(claude-(?:opus|sonnet|haiku|fable)-\d+)\.(\d+)/, "$1-$2");
      return { id: `orchestrator-${norm}`, effort: depth };
    }
    const g4 = tail.match(/(?:gemini[\s-]*4[\s-]*)?(neon|carbon|argon|hydrogen)$/);
    const variant = g4 ? g4[1] : tail.replace(/\s+/g, "-");
    const id =
      !variant || variant === "carbon"
        ? "gemini-pro-orchestrator"
        : `gemini-pro-orchestrator-${variant}`;
    return { id, effort: depth };
  }
  let id = raw
    .toLowerCase()
    .replace(/\([^)]*\)/g, "")
    .trim()
    .replace(/\s+/g, "-")
    .replace(/-(low|medium|high|xhigh|extra-high|max|minimal)$/, "");
  id = id.replace(/(claude-(?:opus|sonnet|haiku|fable)-\d+)\.(\d+)/, "$1-$2");
  return { id: id || "unknown", effort: depth };
}

export function pricingKey(request: { model?: string; role?: string }): string {
  const raw = String(request?.model || "").trim();
  if (/^gemini-flash-worker-agy$/i.test(raw)) return "gemini-4-hydrogen";
  if (/^gemini-(?:4-)?neon-worker-agy$/i.test(raw)) return "gemini-4-neon";
  if (/^gemini-pro-(?:default|agent|b)$/i.test(raw)) return "gemini-3.1-pro";
  if (/^gemini-3-flash-(?:[abd]|agent)$/i.test(raw)) return "gemini-3.5-flash";
  if (/^gemini-3-flash-c$/i.test(raw)) return "gemini-3-flash";
  if (/^gemini-3\.8-flash-n$/i.test(raw)) return "gemini-3.8-flash";
  if (/^gemini-3\.7-flash-safety-le$/i.test(raw)) return "gemini-3.7-flash";
  if (/orchestrator/i.test(raw)) {
    if (request?.role === "execution" && /^orchestrator\b/i.test(raw)) {
      return "gemini-4-hydrogen";
    }
    const claude = raw.match(
      /(?:claude[\s-]*)?(opus|sonnet|haiku|fable)[\s-]*(\d+)(?:[.-](\d+))?/i,
    );
    if (claude) {
      return `claude-${claude[1].toLowerCase()}-${claude[2]}${claude[3] ? `-${claude[3]}` : ""}`;
    }
    const gFlash = raw.match(/gemini[\s-]*(\d+(?:\.\d+)?)[\s-]*flash/i);
    if (gFlash) return `gemini-${gFlash[1]}-flash`;
    if (/helix/i.test(raw)) return "gemini-4-helix";
    if (/hydrogen/i.test(raw)) return "gemini-4-hydrogen";
    if (/neon/i.test(raw)) return "gemini-4-neon";
    if (/argon/i.test(raw)) return "gemini-4-argon";
    if (/carbon/i.test(raw)) return "gemini-4-carbon";
    if (request?.role === "execution") return "gemini-4-hydrogen";
    return "gemini-4-carbon";
  }
  const flashLow = raw.match(/^gemini[\s-]*(3\.[678])[\s-]*flash[\s-]*(?:\(\s*low\s*\)|-low)$/i);
  if (flashLow) return `gemini-${flashLow[1]}-flash-low`;
  if (/^gemini[\s-]*3\.5[\s-]*flash[\s-]*(?:\(\s*extra[\s-]*low\s*\)|-extra-low)$/i.test(raw)) {
    return "gemini-3.5-flash-extra-low";
  }
  const bareClaude = raw.match(
    /^(opus|sonnet|haiku|fable)[\s-]+(\d+)(?:[.-](\d+))?(?:\b|\s|\()/i,
  );
  if (bareClaude) {
    return `claude-${bareClaude[1].toLowerCase()}-${bareClaude[2]}${bareClaude[3] ? `-${bareClaude[3]}` : ""}`;
  }
  const codename = raw.match(/^gemini-(hydrogen|neon|helix)(?=-|$)/i);
  if (codename) return `gemini-4-${codename[1].toLowerCase()}`;
  return modelKey(raw);
}

export function activeRateNumbers(
  rate: ModelPriceRate,
  atMs?: number | null,
): { input: number; cache: number; output: number } {
  const date =
    typeof atMs === "number" && Number.isFinite(atMs)
      ? new Date(atMs).toISOString().slice(0, 10)
      : new Date().toISOString().slice(0, 10);
  if (rate.until && rate.next && date >= rate.until) {
    return rate.next;
  }
  return { input: rate.input, cache: rate.cache, output: rate.output };
}

export function findRateForModel(
  modelLabel: string,
  role = "",
  rates: readonly ModelPriceRate[] = OFFICIAL_PRICING_RATES,
): ModelPriceRate | null {
  const key = pricingKey({ model: modelLabel, role });
  if (!key) return null;
  let rate = rates.find((r) => r.model === key) ?? null;
  if (!rate) {
    let bestLen = -1;
    for (const r of rates) {
      if (key.startsWith(`${r.model}-`) && r.model.length > bestLen) {
        rate = r;
        bestLen = r.model.length;
      }
    }
  }
  return rate;
}

export function estimateCostUsd(
  request: UsageRequestEvent,
  rates: readonly ModelPriceRate[] = OFFICIAL_PRICING_RATES,
): number | null {
  const rate = findRateForModel(request.model, request.role, rates);
  if (!rate) return null;
  const active = activeRateNumbers(rate, request.timestampMs);
  const inputTokens = Number(request.inputTokens) || 0;
  const cacheReadTokens = Number(request.cacheReadTokens) || 0;
  const outputTokens = Number(request.outputTokens) || 0;
  if (inputTokens + cacheReadTokens + outputTokens <= 0) return 0;
  const cost =
    (inputTokens * active.input +
      cacheReadTokens * active.cache +
      outputTokens * active.output) /
    1_000_000;
  return Number.isFinite(cost) ? cost : null;
}

export function priceRequests(requests: UsageRequestEvent[]): PricedUsageRequest[] {
  return requests.map((r) => ({
    ...r,
    costUsd: estimateCostUsd(r),
  }));
}

export function requestQuotaPoolKey(
  modelLabel = "",
  hasArgonPool = false,
  hasCarbonPool = false,
  role = "",
): string {
  const raw = String(modelLabel || "").trim();
  if (!raw) return "";
  if (role === "execution" && /^orchestrator\b/i.test(raw)) return "gemini";
  if (/claude|anthropic|opus|sonnet|haiku|fable|gpt|openai|\bo[134](?:[-_\s]|$)|\b3p\b/i.test(raw)) {
    return "claude";
  }
  if (
    hasCarbonPool &&
    (/carbon/i.test(raw) ||
      (/^(?:gemini-pro-)?orchestrator\b/i.test(raw) &&
        !/neon|argon|hydrogen|helix|flash|worker/i.test(raw)))
  ) {
    return "carbon";
  }
  if (hasArgonPool && /argon/i.test(raw)) return "argon";
  if (/gemini|orchestrator|carbon|argon|neon|hydrogen|helix/i.test(raw)) return "gemini";
  return "";
}

export function resolveWeeklyQuotaWindow(
  quotaPools: QuotaPoolItem[] | null | undefined,
  now = Date.now(),
): ResolvedDateRange {
  const pools: WeeklyPoolWindow[] = [];
  const poolMap = new Map<string, WeeklyPoolWindow>();

  for (const qp of quotaPools ?? []) {
    const bucket = qp.windowWeekly;
    if (!bucket) continue;
    const resetMs = bucket.resetTime ? Date.parse(bucket.resetTime) : NaN;
    const validReset = Number.isFinite(resetMs) ? resetMs : null;
    const rawFrac =
      typeof bucket.remainingFraction === "number" && Number.isFinite(bucket.remainingFraction)
        ? Math.max(0, Math.min(1, bucket.remainingFraction))
        : null;
    let state: WeeklyPoolWindow["state"] = "unknown";
    let startMs = now - WEEKLY_DURATION_MS;
    if (validReset != null) {
      if (validReset > now) {
        state = "active";
        startMs = validReset - WEEKLY_DURATION_MS;
      } else {
        state = "expired";
        startMs = validReset;
      }
    } else if (rawFrac != null && rawFrac >= 1) {
      state = "unstarted";
      startMs = now;
    }
    const win: WeeklyPoolWindow = {
      key: qp.key,
      label: qp.label,
      bucketId: bucket.bucketId,
      remainingFraction: rawFrac,
      resetTimeMs: validReset,
      startMs,
      state,
    };
    if (!poolMap.has(qp.key) || (state === "active" && poolMap.get(qp.key)!.state !== "active")) {
      const idx = pools.findIndex((p) => p.key === qp.key);
      if (idx >= 0) pools[idx] = win;
      else pools.push(win);
      poolMap.set(qp.key, win);
    }
  }

  const activePools = pools.filter((p) => p.state === "active");
  let status: "active" | "unstarted" | "fallback" = "fallback";
  let start = now - WEEKLY_DURATION_MS;
  let resetTimeMs: number | null = null;

  if (activePools.length > 0) {
    status = "active";
    start = Math.min(...activePools.map((p) => p.startMs));
    resetTimeMs = Math.min(...activePools.map((p) => p.resetTimeMs ?? Infinity));
    if (!Number.isFinite(resetTimeMs)) resetTimeMs = null;
  } else if (pools.length > 0 && pools.every((p) => p.state === "unstarted" || p.state === "expired")) {
    status = "unstarted";
    const candidates = pools.map((p) => p.startMs).filter((v) => Number.isFinite(v) && v <= now);
    start = candidates.length ? Math.min(...candidates) : now;
  }

  const hasArgon = poolMap.has("argon");
  const hasCarbon = poolMap.has("carbon");

  const match = (request: PricedUsageRequest): boolean => {
    if (request.timestampMs == null || !Number.isFinite(request.timestampMs)) return false;
    if (request.timestampMs > now) return false;
    const billedAt =
      request.timestampMs +
      (request.durationMs != null && request.durationMs > 0 ? request.durationMs : 0);
    if (!pools.length) return billedAt >= start;
    const pk = requestQuotaPoolKey(request.model, hasArgon, hasCarbon, request.role);
    const pool = pk ? poolMap.get(pk) : null;
    if (pool) {
      if (pool.state === "active") return billedAt >= pool.startMs;
      if (pool.state === "expired") return billedAt >= (pool.resetTimeMs ?? start);
      if (pool.state === "unstarted") return false;
      return billedAt >= pool.startMs;
    }
    if (status === "unstarted") return false;
    return billedAt >= start;
  };

  return {
    start,
    end: now,
    status,
    resetTimeMs,
    pools,
    activePools,
    match,
  };
}

export function resolveDateRange(
  preset: DateRangePreset,
  now = Date.now(),
  options: {
    customStart?: string;
    customEnd?: string;
    oldestTimestamp?: number | null;
    quotaPools?: QuotaPoolItem[] | null;
  } = {},
): ResolvedDateRange {
  if (preset === "weeklyQuota") {
    return resolveWeeklyQuotaWindow(options.quotaPools, now);
  }
  const end = now;
  const startDate = new Date(now);
  startDate.setHours(0, 0, 0, 0);
  if (preset === "today") return { start: +startDate, end };
  if (preset === "24h") return { start: now - DAY_MS, end };
  if (preset === "yesterday") {
    const until = +startDate;
    startDate.setDate(startDate.getDate() - 1);
    return { start: +startDate, end: until };
  }
  if (preset === "week") {
    startDate.setDate(startDate.getDate() - ((startDate.getDay() + 6) % 7));
    return { start: +startDate, end };
  }
  if (preset === "month") {
    startDate.setDate(1);
    return { start: +startDate, end };
  }
  if (preset === "30d") {
    startDate.setDate(startDate.getDate() - 29);
    return { start: +startDate, end };
  }
  if (preset === "custom") {
    const a = Date.parse(`${options.customStart || ""}T00:00:00`);
    const bDate = new Date(`${options.customEnd || ""}T00:00:00`);
    bDate.setDate(bDate.getDate() + 1);
    const b = +bDate;
    if (!Number.isFinite(a) || !Number.isFinite(b)) {
      return { start: now - DAY_MS, end };
    }
    if (a < b) return { start: a, end: b };
    const until = new Date(a);
    until.setDate(until.getDate() + 1);
    return { start: Date.parse(`${options.customEnd || ""}T00:00:00`), end: +until };
  }
  if (preset === "all") {
    return {
      start:
        typeof options.oldestTimestamp === "number" && Number.isFinite(options.oldestTimestamp)
          ? options.oldestTimestamp
          : now - 30 * DAY_MS,
      end,
    };
  }
  return { start: +startDate, end };
}

export function isAuxiliaryRequest(r: UsageRequestEvent): boolean {
  return Boolean(
    r.kind === "compaction" ||
      r.role === "compaction" ||
      r.kind === "checkpoint" ||
      r.role === "checkpoint",
  );
}

function summarizeTtftPool(genuine: number[], fallback: number[]): number | null {
  const pool = genuine.length ? genuine : fallback;
  return pool.length ? Math.round(pool.reduce((s, v) => s + v, 0) / pool.length) : null;
}

export function summarizeRequests(
  requests: PricedUsageRequest[],
  range: ResolvedDateRange,
): OverviewSummary {
  const selected = requests.filter(
    (r) =>
      r.timestampMs != null &&
      Number.isFinite(r.timestampMs) &&
      (typeof range.match === "function"
        ? range.match(r)
        : r.timestampMs >= range.start && r.timestampMs < range.end),
  );

  type AccModel = {
    id: string;
    requests: number;
    success: number;
    errors: number;
    tokens: number;
    inputTokens: number;
    cacheReadTokens: number;
    outputTokens: number;
    cost: number;
    priced: number;
    zeroCostErrs: number;
    output: number;
    duration: number;
    peakTps: number | null;
    efforts: Set<string>;
  };

  const models = new Map<string, AccModel>();
  const modelTtfts = new Map<string, { genuine: number[]; fallback: number[] }>();

  const ensureModel = (id: string): AccModel => {
    let m = models.get(id);
    if (!m) {
      m = {
        id,
        requests: 0,
        success: 0,
        errors: 0,
        tokens: 0,
        inputTokens: 0,
        cacheReadTokens: 0,
        outputTokens: 0,
        cost: 0,
        priced: 0,
        zeroCostErrs: 0,
        output: 0,
        duration: 0,
        peakTps: null,
        efforts: new Set(),
      };
      models.set(id, m);
    }
    return m;
  };

  let tokens = 0;
  let inputTokens = 0;
  let cacheReadTokens = 0;
  let outputTokens = 0;
  let cost = 0;
  let priced = 0;
  let zeroCostErrs = 0;
  let success = 0;
  let errors = 0;
  let retries = 0;

  const points: SparkPoint[] = Array.from({ length: 32 }, () => ({
    tokens: 0,
    requests: 0,
    cost: 0,
  }));
  const width = Math.max(1, range.end - range.start);

  for (const r of selected) {
    const { id, effort } = modelIdentity(r.model);
    const m = ensureModel(id);
    if (effort) m.efforts.add(effort);

    const inTok = r.inputTokens || 0;
    const cacheTok = r.cacheReadTokens || 0;
    const outTok = r.outputTokens || 0;
    const count = inTok + cacheTok + outTok;

    m.requests++;
    m.tokens += count;
    m.inputTokens += inTok;
    m.cacheReadTokens += cacheTok;
    m.outputTokens += outTok;
    tokens += count;
    inputTokens += inTok;
    cacheReadTokens += cacheTok;
    outputTokens += outTok;
    retries += r.retries || 0;

    if (r.status === "success") {
      success++;
      m.success++;
    }
    const isErr = r.status === "error" || (typeof r.error === "string" && r.error.trim() !== "");
    if (r.status === "error") {
      errors++;
      m.errors++;
    }
    const hasValidCost = typeof r.costUsd === "number" && Number.isFinite(r.costUsd);
    const zeroTokenErr = isErr && count <= 0;
    const reqCost = !zeroTokenErr && hasValidCost ? r.costUsd! : null;
    if (reqCost != null) {
      cost += reqCost;
      priced++;
      m.cost += reqCost;
      m.priced++;
    } else if (zeroTokenErr && hasValidCost) {
      zeroCostErrs++;
      m.zeroCostErrs++;
    }

    const genMs =
      r.effectiveGenMs != null && r.effectiveGenMs > 0
        ? r.effectiveGenMs
        : r.durationMs != null && r.durationMs > 0
          ? r.durationMs
          : 0;
    const aux = isAuxiliaryRequest(r);
    if (!aux && genMs > 0 && outTok > 0) {
      m.output += outTok;
      m.duration += genMs;
      const tpsVal = r.tps ?? (outTok * 1000) / genMs;
      m.peakTps = m.peakTps == null ? tpsVal : Math.max(m.peakTps, tpsVal);
    }
    if (!aux && r.ttftMs != null && Number.isFinite(r.ttftMs) && r.ttftMs > 0) {
      const isBufferedTail =
        outTok > 0 &&
        r.streamingMs != null &&
        Number.isFinite(r.streamingMs) &&
        (r.streamingMs < 500 || (outTok * 1000) / r.streamingMs > 500);
      let bucket = modelTtfts.get(id);
      if (!bucket) {
        bucket = { genuine: [], fallback: [] };
        modelTtfts.set(id, bucket);
      }
      if (isBufferedTail) bucket.fallback.push(r.ttftMs);
      else bucket.genuine.push(r.ttftMs);
    }

    const ts = r.timestampMs ?? range.start;
    const idx = Math.min(31, Math.max(0, Math.floor(((ts - range.start) / width) * 32)));
    points[idx].tokens += count;
    points[idx].requests++;
    points[idx].cost += reqCost ?? 0;
  }

  const totalIn = inputTokens + cacheReadTokens;
  const cacheHitPercent = totalIn > 0 ? Number(((cacheReadTokens / totalIn) * 100).toFixed(1)) : null;

  const modelRows: ModelSummaryRow[] = [...models.values()]
    .map((m) => {
      const mIn = m.inputTokens + m.cacheReadTokens;
      const ttftBucket = modelTtfts.get(m.id);
      return {
        id: m.id,
        requests: m.requests,
        success: m.success,
        errors: m.errors,
        tokens: m.tokens,
        inputTokens: m.inputTokens,
        cacheReadTokens: m.cacheReadTokens,
        outputTokens: m.outputTokens,
        cacheHitPercent: mIn > 0 ? Number(((m.cacheReadTokens / mIn) * 100).toFixed(1)) : null,
        cost: m.priced ? m.cost : m.zeroCostErrs ? 0 : null,
        priced: m.priced,
        avgTtftMs: ttftBucket ? summarizeTtftPool(ttftBucket.genuine, ttftBucket.fallback) : null,
        avgTps: m.duration > 0 ? (m.output * 1000) / m.duration : null,
        peakTps: m.peakTps,
        efforts: [...m.efforts].sort(),
      };
    })
    .sort((a, b) => b.tokens - a.tokens || a.id.localeCompare(b.id));

  return {
    requests: selected,
    tokens,
    inputTokens,
    cacheReadTokens,
    outputTokens,
    cacheHitPercent,
    cost: priced ? cost : zeroCostErrs || !selected.length ? 0 : null,
    priced,
    success,
    errors,
    retries,
    points,
    models: modelRows,
  };
}

export function annotateCacheAnomalies(
  requests: PricedUsageRequest[],
  {
    maxGapMs = 180_000,
    minPrevCache = 4_000,
    minPrevHit = 50,
    minCurInput = 4_000,
    minMissedInput = 16_000,
    minKeepRatio = 0.6,
  } = {},
): Map<string, CacheAnomaly> {
  const anomalies = new Map<string, CacheAnomaly>();
  if (!requests.length) return anomalies;

  const ordered = requests
    .filter((r) => r.conversationId && r.timestampMs != null && r.status !== "error")
    .slice()
    .sort(
      (a, b) =>
        (a.timestampMs ?? 0) - (b.timestampMs ?? 0) ||
        String(a.id || "").localeCompare(String(b.id || "")),
    );

  const cachedModels = new Set<string>();
  for (const r of ordered) {
    if ((r.cacheReadTokens || 0) > 0) cachedModels.add(modelIdentity(r.model).id);
  }

  type PrevState = {
    timestampMs: number;
    cache: number;
    hit: number;
    totalIn: number;
    anomalous: boolean;
    modelId: string;
  };
  const lastByKey = new Map<string, PrevState>();
  const lastByConv = new Map<string, PrevState & { compactedAfter?: boolean }>();

  for (const r of ordered) {
    const ts = r.timestampMs ?? 0;
    if (r.kind === "compaction" || r.role === "compaction") {
      for (const k of [...lastByKey.keys()]) {
        if (k.startsWith(`${r.conversationId}::`)) lastByKey.delete(k);
      }
      const prevConv = lastByConv.get(r.conversationId);
      if (prevConv) prevConv.compactedAfter = true;
      continue;
    }
    if (isAuxiliaryRequest(r)) continue;

    const modelId = modelIdentity(r.model).id;
    const key = `${r.conversationId}::${modelId}`;
    const curIn = r.inputTokens || 0;
    const curCache = r.cacheReadTokens || 0;
    const curTotalIn = curIn + curCache;
    const curHit = curTotalIn > 0 ? Number(((curCache / curTotalIn) * 100).toFixed(1)) : null;

    const prev = lastByKey.get(key);
    const prevConv = lastByConv.get(r.conversationId);
    let anomalous = false;

    if (prev && curHit != null && curTotalIn >= minCurInput && curTotalIn >= prev.totalIn * minKeepRatio) {
      const gapMs = ts - prev.timestampMs;
      if (gapMs >= 0 && gapMs <= maxGapMs) {
        if (prev.cache >= minPrevCache && prev.hit >= minPrevHit) {
          if (curCache === 0) {
            anomalies.set(r.id, {
              kind: "cleared",
              cause: "prefix_drop",
              gapMs,
              prevHit: prev.hit,
              curHit: 0,
              prevCache: prev.cache,
              curCache: 0,
              prevTotalIn: prev.totalIn,
              curTotalIn,
              prevModel: prev.modelId,
              curModel: modelId,
            });
            anomalous = true;
          } else if (prev.hit - curHit >= 40 && curHit < 20 && curCache < prev.cache * 0.5) {
            anomalies.set(r.id, {
              kind: "dropped",
              cause: "prefix_drop",
              gapMs,
              prevHit: prev.hit,
              curHit,
              prevCache: prev.cache,
              curCache,
              prevTotalIn: prev.totalIn,
              curTotalIn,
              prevModel: prev.modelId,
              curModel: modelId,
            });
            anomalous = true;
          }
        } else if (
          curCache === 0 &&
          cachedModels.has(modelId) &&
          (prev.anomalous || prev.totalIn >= minMissedInput)
        ) {
          anomalies.set(r.id, {
            kind: "missed",
            cause: "missed",
            gapMs,
            prevHit: prev.hit,
            curHit: 0,
            prevCache: prev.cache,
            curCache: 0,
            prevTotalIn: prev.totalIn,
            curTotalIn,
            prevModel: prev.modelId,
            curModel: modelId,
          });
          anomalous = true;
        }
      } else if (
        gapMs > maxGapMs &&
        prev.cache >= minPrevCache &&
        prev.hit >= minPrevHit &&
        (curCache === 0 || (prev.hit - curHit >= 45 && curHit < 20))
      ) {
        // Natural idle expiration beyond 5-min window
        if (gapMs > 300_000 && gapMs <= 48 * 3_600_000) {
          anomalies.set(r.id, {
            kind: curCache === 0 ? "cleared" : "dropped",
            cause: "ttl_expired",
            gapMs,
            prevHit: prev.hit,
            curHit,
            prevCache: prev.cache,
            curCache,
            prevTotalIn: prev.totalIn,
            curTotalIn,
            prevModel: prev.modelId,
            curModel: modelId,
            effWindowMs: 300_000,
          });
        }
      }
    } else if (
      prevConv &&
      curHit != null &&
      curTotalIn >= minCurInput &&
      prevConv.cache >= minPrevCache &&
      prevConv.hit >= minPrevHit &&
      (curCache === 0 || (prevConv.hit - curHit >= 45 && curHit < 20))
    ) {
      const gapMs = ts - prevConv.timestampMs;
      if (prevConv.compactedAfter || curTotalIn < prevConv.totalIn * minKeepRatio) {
        anomalies.set(r.id, {
          kind: curCache === 0 ? "cleared" : "dropped",
          cause: "compacted",
          gapMs: Math.max(0, gapMs),
          prevHit: prevConv.hit,
          curHit,
          prevCache: prevConv.cache,
          curCache,
          prevTotalIn: prevConv.totalIn,
          curTotalIn,
          prevModel: prevConv.modelId,
          curModel: modelId,
        });
      } else if (prevConv.modelId !== modelId && gapMs >= 0 && gapMs <= 30 * 60_000) {
        anomalies.set(r.id, {
          kind: curCache === 0 ? "cleared" : "dropped",
          cause: "model_switch",
          gapMs,
          prevHit: prevConv.hit,
          curHit,
          prevCache: prevConv.cache,
          curCache,
          prevTotalIn: prevConv.totalIn,
          curTotalIn,
          prevModel: prevConv.modelId,
          curModel: modelId,
        });
      }
    }

    if (curTotalIn >= 2000 && curHit != null) {
      const nextState: PrevState = {
        timestampMs: ts,
        cache: curCache,
        hit: curHit,
        totalIn: curTotalIn,
        anomalous,
        modelId,
      };
      lastByKey.set(key, nextState);
      lastByConv.set(r.conversationId, { ...nextState, compactedAfter: false });
    }
  }
  return anomalies;
}

export function computeWeeklyPoolEstimates(
  requests: PricedUsageRequest[],
  quotaPools: QuotaPoolItem[] | null | undefined,
  now = Date.now(),
): WeeklyPoolEstimate[] {
  const weekly = resolveWeeklyQuotaWindow(quotaPools, now);
  const pools = weekly.pools ?? [];
  if (!pools.length) return [];
  const hasArgon = pools.some((p) => p.key === "argon");
  const hasCarbon = pools.some((p) => p.key === "carbon");

  return pools.map((pool) => {
    let cycleCostUsd = 0;
    if (pool.state === "active") {
      for (const r of requests) {
        if (r.timestampMs == null || r.costUsd == null || r.costUsd <= 0) continue;
        const billedAt =
          r.timestampMs + (r.durationMs != null && r.durationMs > 0 ? r.durationMs : 0);
        if (billedAt < pool.startMs || r.timestampMs > now) continue;
        const pk = requestQuotaPoolKey(r.model, hasArgon, hasCarbon, r.role);
        if (pk === pool.key) {
          cycleCostUsd += r.costUsd;
        }
      }
    }
    const remFrac = pool.remainingFraction;
    const usedFrac = remFrac != null ? Math.max(0, Math.min(1, 1 - remFrac)) : null;
    const estimateUsd =
      usedFrac != null && usedFrac >= 0.01 && cycleCostUsd > 0
        ? cycleCostUsd / usedFrac
        : null;
    const remainingUsd =
      estimateUsd != null && remFrac != null ? estimateUsd * remFrac : null;
    return {
      key: pool.key,
      label: pool.label,
      bucketId: pool.bucketId,
      remainingFraction: remFrac,
      usedFraction: usedFrac,
      cycleCostUsd,
      estimateUsd,
      remainingUsd,
      resetTimeMs: pool.resetTimeMs,
    };
  });
}

export function subscriptionIdentity(quota?: UserQuotaSummary | null): SubscriptionPlanInfo {
  const tierName = (quota?.tierName || "").trim();
  const tierId = (quota?.tierId || "").trim();
  const tierDesc = (quota?.tierDescription || "").trim();
  const planName = (quota?.planName || "").trim();
  const name = tierName || planName || tierId;
  const values = [tierName, tierId, tierDesc, planName].filter(Boolean).join(" ");
  const family: SubscriptionPlanInfo["family"] = /ultra/i.test(values)
    ? "ultra"
    : /\bpro\b/i.test(values)
      ? "pro"
      : /plus/i.test(values)
        ? "plus"
        : /team|business|enterprise/i.test(values)
          ? "team"
          : /free|standard|default/i.test(values)
            ? "free"
            : "unknown";
  const multMatch =
    values.match(/(?:\bultra[\s_-]*|\bpro[\s_-]*|\b)(20|5)\s*[x×](?=$|[\W_])/i)?.[1] ??
    values.match(/\b(20|5)\s*[x×]\s*(?:ultra|pro)\b/i)?.[1] ??
    null;
  const multiplier = multMatch ? Number(multMatch) : null;
  const label =
    family === "ultra" && multiplier
      ? `Google AI Ultra ${multiplier}x`
      : family === "ultra"
        ? tierName || "Google AI Ultra"
        : family === "pro" && multiplier
          ? `${multiplier}x Pro`
          : name || zh.label;
  return {
    family,
    multiplier,
    style: family === "ultra" && multiplier ? `ultra${multiplier}` : family,
    label,
  };
}

export function formatCompactModelName(model: string): string {
  const raw = String(model || "").trim();
  if (!raw) return zh.formatCompactModelName;
  return raw.replace(/^gemini[\s-]+/i, "").trim() || raw;
}

export function distributionModels(
  models: ModelSummaryRow[],
  limit = 5,
): { id: string; tokens: number; cost: number | null }[] {
  const active = models.filter((m) => m.tokens > 0 || (m.cost != null && m.cost > 0));
  const entries = active.slice(0, limit).map((m) => ({
    id: m.id,
    tokens: m.tokens,
    cost: m.cost,
  }));
  const rest = active.slice(limit);
  if (rest.length) {
    const priced = rest.filter((m) => m.cost != null && Number.isFinite(m.cost));
    entries.push({
      id: "__other__",
      tokens: rest.reduce((s, m) => s + m.tokens, 0),
      cost: priced.length ? priced.reduce((s, m) => s + (m.cost ?? 0), 0) : null,
    });
  }
  return entries;
}

export function formatCompactNumber(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value)) return "-";
  const abs = Math.abs(value);
  if (abs >= 1_000_000_000) return `${(value / 1_000_000_000).toFixed(2)}B`;
  if (abs >= 1_000_000) return `${(value / 1_000_000).toFixed(2)}M`;
  if (abs >= 10_000) return `${(value / 1_000).toFixed(1)}K`;
  if (abs >= 1_000) return `${(value / 1_000).toFixed(2)}K`;
  return Math.round(value).toLocaleString();
}

export function formatMoney(
  usd: number | null | undefined,
  currency: "USD" | "CNY" = "USD",
): string {
  if (usd == null || !Number.isFinite(usd)) return "-";
  const val = currency === "CNY" ? usd * USD_TO_CNY_RATE : usd;
  const sym = currency === "CNY" ? "¥" : "$";
  if (val === 0) return `${sym}0.00`;
  if (val < 0.01) return `${sym}${val.toFixed(4)}`;
  if (val < 100) return `${sym}${val.toFixed(2)}`;
  return `${sym}${val.toFixed(1)}`;
}

export function formatEventDateTime(ms: number | null | undefined): string {
  if (ms == null || !Number.isFinite(ms)) return "-";
  const d = new Date(ms);
  const pad = (v: number) => String(v).padStart(2, "0");
  return `${pad(d.getMonth() + 1)}/${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

export function formatShortDate(ms: number): string {
  const d = new Date(ms);
  const pad = (v: number) => String(v).padStart(2, "0");
  return `${pad(d.getMonth() + 1)}/${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function formatGapDuration(ms: number): string {
  const sec = Math.max(0, Math.round((Number(ms) || 0) / 1000));
  if (sec < 60) return zh.formatGapDuration(sec);
  if (sec < 3600) {
    const m = Math.floor(sec / 60);
    const s = sec % 60;
    return s ? zh.formatGapDuration2(m, s) : zh.formatGapDuration3(m);
  }
  return zh.formatGapDuration4((sec / 3600).toFixed(1));
}

export function formatResetCountdown(resetMs: number | null | undefined, nowMs = Date.now()): string {
  if (resetMs == null || !Number.isFinite(resetMs)) return "";
  const diff = resetMs - nowMs;
  if (diff <= 0) return zh.formatResetCountdown;
  const totalMins = Math.max(1, Math.ceil(diff / 60_000));
  const days = Math.floor(totalMins / 1440);
  const hours = Math.floor((totalMins % 1440) / 60);
  const mins = totalMins % 60;
  if (days > 0) return hours > 0 ? zh.formatResetCountdown2(days, hours) : zh.formatResetCountdown3(days);
  if (hours > 0) return mins > 0 ? zh.formatResetCountdown4(hours, mins) : zh.formatResetCountdown5(hours);
  return zh.formatResetCountdown6(mins);
}

export function anomalyBadgeLabel(a: CacheAnomaly): string {
  if (a.cause === "ttl_expired") return zh.anomalyBadgeLabel;
  if (a.cause === "model_switch") return zh.anomalyBadgeLabel2;
  if (a.cause === "compacted") return zh.anomalyBadgeLabel3;
  if (a.cause === "missed") return zh.anomalyBadgeLabel4;
  return a.kind === "cleared" ? zh.anomalyBadgeLabel5 : zh.anomalyBadgeLabel6;
}

export function anomalyTooltip(a: CacheAnomaly): string {
  const gapStr = formatGapDuration(a.gapMs);
  if (a.cause === "ttl_expired") {
    const winStr = a.effWindowMs ? formatGapDuration(a.effWindowMs) : zh.winStr;
    return zh.anomalyTooltip(gapStr, winStr, a.prevHit.toFixed(1), formatCompactNumber(a.prevCache), a.curHit.toFixed(1), formatCompactNumber(a.curCache));
  }
  if (a.cause === "model_switch") {
    return zh.anomalyTooltip2(a.prevModel || "?", a.curModel || "?", gapStr, a.prevHit.toFixed(1), a.curHit.toFixed(1));
  }
  if (a.cause === "compacted") {
    return zh.anomalyTooltip3(formatCompactNumber(a.prevTotalIn), formatCompactNumber(a.curTotalIn));
  }
  if (a.cause === "missed") {
    return zh.anomalyTooltip4(formatCompactNumber(a.prevTotalIn), gapStr);
  }
  return zh.anomalyTooltip5(gapStr, a.prevHit.toFixed(1), formatCompactNumber(a.prevCache), a.curHit.toFixed(1), formatCompactNumber(a.curCache));
}

export const CACHE_WINDOW_DEFAULT_MS = 300_000;
export const CARBON_CACHE_WINDOW_MS = 120_000;
export const CACHE_EXPIRING_MS = 90_000;

export function defaultModelCacheWindowMs(model = ""): number {
  const key = modelIdentity(model).id;
  if (key.includes("carbon")) return CARBON_CACHE_WINDOW_MS;
  return CACHE_WINDOW_DEFAULT_MS;
}

export function formatCacheWindowLabel(windowMs: number): string {
  const mins = Math.max(1, Math.round(windowMs / 60_000));
  return zh.formatCacheWindowLabel(mins);
}

export type ConversationCacheObservation = {
  expiresAtMs: number;
  windowMs: number;
  lastRequestAtMs: number;
  hitRate: number | null;
  cachedTokens: number | null;
  totalInputTokens: number | null;
  model: string;
};

export function computeConversationCacheObservation(
  requests: readonly UsageRequestEvent[] | null | undefined,
  conversationId: string | null | undefined,
  fallbackModel = "",
): ConversationCacheObservation | null {
  if (!requests?.length || !conversationId) return null;
  let latest: UsageRequestEvent | null = null;
  let latestEnd = -1;
  for (const r of requests) {
    if (r.conversationId !== conversationId) continue;
    if (r.status === "error" || (r.error && r.error.trim())) continue;
    if (isAuxiliaryRequest(r)) continue;
    if (r.timestampMs == null || !Number.isFinite(r.timestampMs)) continue;
    const totalIn = (r.inputTokens || 0) + (r.cacheReadTokens || 0);
    if (totalIn <= 0) continue;
    const endMs = r.timestampMs + (r.durationMs != null && r.durationMs > 0 ? r.durationMs : 0);
    if (endMs > latestEnd) {
      latestEnd = endMs;
      latest = r;
    }
  }
  if (!latest || latestEnd <= 0) return null;
  const model = latest.model || fallbackModel;
  const windowMs = defaultModelCacheWindowMs(model);
  const totalIn = (latest.inputTokens || 0) + (latest.cacheReadTokens || 0);
  const hitRate =
    latest.cacheHitPercent != null
      ? latest.cacheHitPercent
      : totalIn > 0
        ? Number(((latest.cacheReadTokens / totalIn) * 100).toFixed(1))
        : null;
  return {
    expiresAtMs: latestEnd + windowMs,
    windowMs,
    lastRequestAtMs: latestEnd,
    hitRate,
    cachedTokens: latest.cacheReadTokens || 0,
    totalInputTokens: totalIn,
    model,
  };
}
