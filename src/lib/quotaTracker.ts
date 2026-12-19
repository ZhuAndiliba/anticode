import type {
  PricedUsageRequest,
  ResolvedDateRange,
  WeeklyAccountFilter,
  WeeklyPoolEstimate,
  WeeklyPoolWindow,
} from "./usageOverview";
import type { QuotaPoolItem } from "../types";

const STORAGE_KEY = "agd.quotaTracker.v1";
const WEEKLY_DURATION_MS = 7 * 86_400_000;

function toHostKey(alias: string): string {
  return JSON.stringify(alias || "local");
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
        !/neon|argon|hydrogen|helium|helix|flash|worker/i.test(raw)))
  ) {
    return "carbon";
  }
  if (hasArgonPool && /argon/i.test(raw)) return "argon";
  if (/gemini|orchestrator|carbon|argon|neon|hydrogen|helium|helix/i.test(raw)) return "gemini";
  return "";
}

export function resolveWeeklyQuotaWindow(
  quotaPools: QuotaPoolItem[] | null | undefined,
  now = Date.now(),
  accountFilter?: WeeklyAccountFilter | null,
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
    if (accountFilter?.isolate && accountFilter.email) {
      if (accountFilter.emailAt(billedAt) !== accountFilter.email) return false;
    }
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
const MAX_TIMELINE_ENTRIES = 512;
const MAX_CHECKPOINTS = 64;
const PING_PONG_MAX_STEP_MS = 120_000;
const PING_PONG_MIN_RUN = 6;
const LONG_IDLE_GAP_MS = 20 * 60_000;
const SETTLEMENT_LAG_MAX_MS = 15 * 60_000;
const RESET_TIME_JITTER_MS = 60_000;
const CYCLE_START_OVERLAP_MS = 15 * 60_000;
// Protobuf float32 0.99f converts to 0.9900000095367432 in float64 -> 1 - 0.99f = 0.00999999046...
const MIN_CALIBRATION_DELTA = 0.0095;
const SUSPECT_COLD_CAP_USD = 5_000;

export type AccountTimelineEntry = {
  email: string; // "" represents a signed-out break
  sinceMs: number;
};

export type QuotaCheckpoint = {
  atMs: number;
  fraction: number;
  observedCost: number;
  observedTokens: number;
  observedRequests: number;
  unpricedRequests?: number;
};

export type EvictedCleanAgg = {
  hadGap: boolean;
  delta: number;
  cost: number;
  tokens: number;
  reqs: number;
};

export type QuotaSampleRecord = {
  id: string; // `${email}::${bucketId}`
  resetTimeMs: number;
  active: boolean;
  lastAt: number;
  evictedClean: EvictedCleanAgg;
  checkpoints: QuotaCheckpoint[];
};

export type HostQuotaLedger = {
  timeline: AccountTimelineEntry[];
  samples: QuotaSampleRecord[];
};

export type QuotaTrackerStore = {
  version: 1;
  hosts: Record<string, HostQuotaLedger>;
};

export type StorageLike = {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
};

export type AccountIsolationContext = {
  email: string;
  isolate: boolean;
  distinctAccountCount: number;
  currentAccountSinceMs: number | null;
  emailAt: (timestampMs: number) => string;
};

type SegmentCandidate = {
  startMs: number;
  endAtMs: number;
  lastActiveAtMs: number;
  dFrac: number;
  dCost: number;
  dTok: number;
  dReqs: number;
  dtMs: number;
  rate: number;
};

type EvaluatedSegments = {
  hadGap: boolean;
  deferredTail: boolean;
  delta: number;
  cost: number;
  tokens: number;
  reqs: number;
};

export function normalizeAccountEmail(value: string | null | undefined): string {
  return typeof value === "string" && value.trim() ? value.trim().toLowerCase() : "";
}

function emptyEvictedClean(): EvictedCleanAgg {
  return { hadGap: false, delta: 0, cost: 0, tokens: 0, reqs: 0 };
}

function sanitizeEvictedClean(raw: Partial<EvictedCleanAgg> | null | undefined): EvictedCleanAgg {
  if (!raw || typeof raw !== "object") return emptyEvictedClean();
  return {
    hadGap: Boolean(raw.hadGap),
    delta: typeof raw.delta === "number" && Number.isFinite(raw.delta) && raw.delta > 0 ? raw.delta : 0,
    cost: typeof raw.cost === "number" && Number.isFinite(raw.cost) && raw.cost > 0 ? raw.cost : 0,
    tokens: typeof raw.tokens === "number" && Number.isFinite(raw.tokens) && raw.tokens > 0 ? raw.tokens : 0,
    reqs: typeof raw.reqs === "number" && Number.isFinite(raw.reqs) && raw.reqs > 0 ? raw.reqs : 0,
  };
}

function stripPingPongBursts(entries: AccountTimelineEntry[]): AccountTimelineEntry[] {
  if (entries.length < PING_PONG_MIN_RUN + 1) return entries;
  const keep = new Array<boolean>(entries.length).fill(true);
  let i = 0;
  while (i < entries.length - 1) {
    if (entries[i + 1].sinceMs - entries[i].sinceMs > PING_PONG_MAX_STEP_MS) {
      i++;
      continue;
    }
    let j = i;
    const emails = new Set<string>([entries[i].email]);
    while (j < entries.length - 1 && entries[j + 1].sinceMs - entries[j].sinceMs <= PING_PONG_MAX_STEP_MS) {
      emails.add(entries[j + 1].email);
      j++;
    }
    if (j - i >= PING_PONG_MIN_RUN && emails.size <= 3) {
      for (let k = i; k < j; k++) keep[k] = false;
    }
    i = j + 1;
  }
  return entries.filter((_, idx) => keep[idx]);
}

function collapseTimeline(entries: AccountTimelineEntry[]): AccountTimelineEntry[] {
  const sorted = entries
    .filter((e) => e && typeof e.email === "string" && Number.isFinite(e.sinceMs) && e.sinceMs >= 0)
    .map((e) => ({ email: normalizeAccountEmail(e.email), sinceMs: e.sinceMs }))
    .sort((a, b) => a.sinceMs - b.sinceMs);
  const out: AccountTimelineEntry[] = [];
  for (const entry of sorted) {
    if (!out.length || out[out.length - 1].email !== entry.email) {
      out.push(entry);
    }
  }
  return out.slice(-MAX_TIMELINE_ENTRIES);
}

function healRefundedCheckpoints(
  checkpoints: QuotaCheckpoint[],
  currentFraction: number,
): QuotaCheckpoint[] {
  if (!checkpoints.length) return checkpoints;
  const trimmed = checkpoints.slice();
  while (trimmed.length > 0 && currentFraction > trimmed[trimmed.length - 1].fraction + 0.0004) {
    trimmed.pop();
  }
  return trimmed;
}

function evaluateCheckpointSegments(
  points: QuotaCheckpoint[],
  priorClean: Partial<EvictedCleanAgg> | null | undefined,
  nowMs: number,
): EvaluatedSegments {
  const base = sanitizeEvictedClean(priorClean);
  let gapDetected =
    base.hadGap &&
    (base.reqs > 0 || !points.length || points[0].fraction <= 0.98 || points[0].observedRequests > 2);

  if (points.length && points[0].fraction <= 0.95 && points[0].observedRequests === 0 && base.reqs === 0) {
    gapDetected = true;
  }
  if (points.length && (points[0].unpricedRequests ?? 0) > 0) {
    gapDetected = true;
  }

  const candidates: SegmentCandidate[] = [];
  for (let i = 1; i < points.length; i++) {
    const prev = points[i - 1];
    const cur = points[i];
    const dFrac = prev.fraction - cur.fraction;
    const dCost = cur.observedCost - prev.observedCost;
    const dTok = cur.observedTokens - prev.observedTokens;
    const dReqs = cur.observedRequests - prev.observedRequests;
    const dUnpriced = (cur.unpricedRequests ?? 0) - (prev.unpricedRequests ?? 0);
    const dtMs = cur.atMs - prev.atMs;

    if (dCost < -0.01 || dUnpriced > 0) {
      gapDetected = true;
      continue;
    }

    if (dFrac > 0 && dReqs <= 0) {
      const prevCand = candidates.length ? candidates[candidates.length - 1] : null;
      const lagMs = prevCand ? cur.atMs - prevCand.lastActiveAtMs : Infinity;
      const mergedRate = prevCand ? prevCand.dCost / (prevCand.dFrac + dFrac) : 0;
      if (prevCand && lagMs >= 0 && lagMs <= SETTLEMENT_LAG_MAX_MS && mergedRate >= 20) {
        prevCand.dFrac += dFrac;
        prevCand.dtMs += Math.max(0, dtMs);
        prevCand.endAtMs = cur.atMs;
        prevCand.rate = mergedRate;
        continue;
      }
      if (dFrac >= 0.005 && dtMs >= 30_000) {
        gapDetected = true;
      }
      continue;
    }

    if (dFrac > 0 && dReqs > 0 && dCost > 0) {
      candidates.push({
        startMs: prev.atMs,
        endAtMs: cur.atMs,
        lastActiveAtMs: cur.atMs,
        dFrac,
        dCost,
        dTok: Math.max(0, dTok),
        dReqs,
        dtMs,
        rate: dCost / dFrac,
      });
    }
  }

  const shortActive = candidates.filter((c) => c.dtMs < LONG_IDLE_GAP_MS);
  let refRate = 0;
  if (base.delta >= 0.005 && base.cost > 0) {
    refRate = base.cost / base.delta;
  } else if (shortActive.length >= 2) {
    const sDelta = shortActive.reduce((a, c) => a + c.dFrac, 0);
    const sCost = shortActive.reduce((a, c) => a + c.dCost, 0);
    if (sDelta >= 0.002 && sCost > 0) refRate = sCost / sDelta;
  }

  const kept: SegmentCandidate[] = [];
  for (const seg of candidates) {
    if (refRate > 0 && seg.dtMs >= LONG_IDLE_GAP_MS && seg.dFrac >= 0.005 && seg.rate < refRate * 0.25) {
      gapDetected = true;
      continue;
    }
    kept.push(seg);
  }

  // Defer fresh trailing burst whose local DB spend hasn't settled in Google's quota fraction yet
  let deferredTail = false;
  if (kept.length >= 1) {
    const tail = kept[kept.length - 1];
    const priorSegs = kept.slice(0, -1);
    const hasCleanP0 =
      !gapDetected &&
      base.reqs === 0 &&
      points.length >= 2 &&
      points[0].observedRequests > 0 &&
      points[0].observedCost > 0 &&
      points[0].fraction < 1;
    const settledDelta =
      base.delta + (hasCleanP0 ? 1 - points[0].fraction : 0) + priorSegs.reduce((a, c) => a + c.dFrac, 0);
    const settledCost =
      base.cost + (hasCleanP0 ? points[0].observedCost : 0) + priorSegs.reduce((a, c) => a + c.dCost, 0);
    const settledReqs =
      base.reqs + (hasCleanP0 ? points[0].observedRequests : 0) + priorSegs.reduce((a, c) => a + c.dReqs, 0);
    const effectiveNow = Number.isFinite(nowMs) ? nowMs : tail.endAtMs;
    if (
      settledDelta >= MIN_CALIBRATION_DELTA &&
      settledReqs >= 5 &&
      settledCost > 0 &&
      effectiveNow - tail.lastActiveAtMs <= SETTLEMENT_LAG_MAX_MS &&
      tail.rate > (settledCost / settledDelta) * 2.2
    ) {
      kept.pop();
      deferredTail = true;
    }
  }

  let winDelta = 0;
  let winCost = 0;
  let winTokens = 0;
  let winReqs = 0;
  for (const seg of kept) {
    winDelta += seg.dFrac;
    winCost += seg.dCost;
    winTokens += seg.dTok;
    winReqs += seg.dReqs;
  }

  const totalDelta = base.delta + winDelta;
  const totalCost = base.cost + winCost;
  const totalTokens = base.tokens + winTokens;
  const totalReqs = base.reqs + winReqs;
  const enoughClean =
    (totalDelta >= MIN_CALIBRATION_DELTA && totalReqs >= 5 && totalCost > 0) ||
    (totalDelta >= 0.005 && totalReqs >= 20 && totalCost >= 2);

  // Detect prefix skew (e.g. external device spend or unattributed pre-switch account spend before p0)
  if (!gapDetected && base.reqs === 0 && points.length >= 2 && points[0].fraction < 1 && enoughClean) {
    const prefixUsed = 1 - points[0].fraction;
    const prefixRate = prefixUsed > 0 ? points[0].observedCost / prefixUsed : 0;
    const cleanRate = totalCost / totalDelta;
    if (
      (points[0].fraction <= 0.95 && prefixRate < cleanRate * 0.65) ||
      (prefixRate > cleanRate * 2.2 && points[0].observedCost > 5)
    ) {
      gapDetected = true;
    }
  }

  return {
    hadGap: gapDetected,
    deferredTail,
    delta: totalDelta,
    cost: totalCost,
    tokens: totalTokens,
    reqs: totalReqs,
  };
}

function defaultStorage(): StorageLike | null {
  try {
    if (typeof globalThis !== "undefined" && "localStorage" in globalThis && globalThis.localStorage) {
      return globalThis.localStorage;
    }
  } catch {
    // Ignore restricted environments
  }
  return null;
}

export class QuotaTracker {
  private store: QuotaTrackerStore;
  private storage: StorageLike | null;

  constructor(storage?: StorageLike | null) {
    this.storage = storage === undefined ? defaultStorage() : storage;
    this.store = this.load();
  }

  private load(): QuotaTrackerStore {
    if (!this.storage) return { version: 1, hosts: {} };
    try {
      const raw = this.storage.getItem(STORAGE_KEY);
      if (!raw) return { version: 1, hosts: {} };
      const parsed = JSON.parse(raw) as Partial<QuotaTrackerStore>;
      if (!parsed || typeof parsed !== "object" || !parsed.hosts || typeof parsed.hosts !== "object") {
        return { version: 1, hosts: {} };
      }
      const hosts: Record<string, HostQuotaLedger> = {};
      for (const [k, v] of Object.entries(parsed.hosts)) {
        if (!v || typeof v !== "object") continue;
        const timeline = collapseTimeline(stripPingPongBursts(Array.isArray(v.timeline) ? v.timeline : []));
        const samples = Array.isArray(v.samples)
          ? v.samples.filter(
              (s): s is QuotaSampleRecord =>
                Boolean(s && typeof s.id === "string" && Number.isFinite(s.resetTimeMs)),
            )
          : [];
        hosts[k] = { timeline, samples };
      }
      return { version: 1, hosts };
    } catch {
      return { version: 1, hosts: {} };
    }
  }

  private save(): void {
    if (!this.storage) return;
    try {
      this.storage.setItem(STORAGE_KEY, JSON.stringify(this.store));
    } catch {
      // Ignore storage quota errors
    }
  }

  private getLedger(hostAlias: string): HostQuotaLedger {
    const key = toHostKey(hostAlias || "local");
    let ledger = this.store.hosts[key];
    if (!ledger) {
      ledger = { timeline: [], samples: [] };
      this.store.hosts[key] = ledger;
    }
    return ledger;
  }

  recordAccount(
    hostAlias: string,
    email: string | null | undefined,
    now = Date.now(),
    options: { forceFreshStart?: boolean } = {},
  ): AccountTimelineEntry[] {
    const normalized = normalizeAccountEmail(email);
    if (!normalized) return this.getTimeline(hostAlias);
    const ledger = this.getLedger(hostAlias);
    const ts = Number.isFinite(now) ? now : Date.now();

    if (!ledger.timeline.length) {
      ledger.timeline.push({ email: normalized, sinceMs: options.forceFreshStart ? ts : 0 });
      this.save();
      return ledger.timeline.map((e) => ({ ...e }));
    }

    const last = ledger.timeline[ledger.timeline.length - 1];
    if (last.email === normalized && !options.forceFreshStart) {
      return ledger.timeline.map((e) => ({ ...e }));
    }

    if (options.forceFreshStart && last.email === normalized) {
      last.sinceMs = ts;
    } else {
      const sinceMs = ts > last.sinceMs ? ts : last.sinceMs + 1;
      ledger.timeline.push({ email: normalized, sinceMs });
      if (ledger.timeline.length > MAX_TIMELINE_ENTRIES) {
        ledger.timeline = ledger.timeline.slice(-MAX_TIMELINE_ENTRIES);
      }
    }
    this.save();
    return ledger.timeline.map((e) => ({ ...e }));
  }

  recordLogout(hostAlias: string, now = Date.now()): void {
    const ledger = this.getLedger(hostAlias);
    const ts = Number.isFinite(now) ? now : Date.now();
    if (!ledger.timeline.length) {
      // Mark an explicit break so the next login won't inherit pre-logout local history
      ledger.timeline.push({ email: "", sinceMs: ts });
      this.save();
      return;
    }
    const last = ledger.timeline[ledger.timeline.length - 1];
    if (last.email === "") return;
    const sinceMs = ts > last.sinceMs ? ts : last.sinceMs + 1;
    ledger.timeline.push({ email: "", sinceMs });
    if (ledger.timeline.length > MAX_TIMELINE_ENTRIES) {
      ledger.timeline = ledger.timeline.slice(-MAX_TIMELINE_ENTRIES);
    }
    this.save();
  }

  /**
   * Explicitly sets "now" as the start boundary for the current account on this host
   * and clears prior checkpoint history for that account so legacy pre-switch spend is excluded.
   */
  resetAccountCalibrationBaseline(
    hostAlias: string,
    email: string | null | undefined,
    now = Date.now(),
  ): void {
    const normalized = normalizeAccountEmail(email);
    if (!normalized) return;
    const ledger = this.getLedger(hostAlias);
    const ts = Number.isFinite(now) ? now : Date.now();
    // Insert an unattributed gap right before `ts` if needed so older requests belong to ""
    if (!ledger.timeline.length) {
      ledger.timeline.push({ email: normalized, sinceMs: ts });
    } else {
      const last = ledger.timeline[ledger.timeline.length - 1];
      if (last.email === normalized) {
        if (ledger.timeline.length === 1) {
          last.sinceMs = ts;
        } else {
          // Close the earlier span for this email by inserting a break right before ts
          const breakTs = Math.max(last.sinceMs + 1, ts - 1);
          if (breakTs < ts) {
            ledger.timeline.push({ email: "", sinceMs: breakTs });
          }
          ledger.timeline.push({ email: normalized, sinceMs: ts });
        }
      } else {
        const sinceMs = ts > last.sinceMs ? ts : last.sinceMs + 1;
        ledger.timeline.push({ email: normalized, sinceMs });
      }
    }
    // Reset checkpoints for this account so calibration starts clean from now
    const prefix = `${normalized}::`;
    ledger.samples = ledger.samples.filter((s) => !s.id.startsWith(prefix));
    this.save();
  }

  getTimeline(hostAlias: string): AccountTimelineEntry[] {
    const key = toHostKey(hostAlias || "local");
    const ledger = this.store.hosts[key];
    return ledger ? ledger.timeline.map((e) => ({ ...e })) : [];
  }

  emailAt(hostAlias: string, timestampMs: number): string {
    if (!Number.isFinite(timestampMs)) return "";
    const key = toHostKey(hostAlias || "local");
    const ledger = this.store.hosts[key];
    if (!ledger || !ledger.timeline.length) return "";
    for (let i = ledger.timeline.length - 1; i >= 0; i--) {
      if (timestampMs >= ledger.timeline[i].sinceMs) {
        return ledger.timeline[i].email;
      }
    }
    return "";
  }

  getIsolationContext(hostAlias: string, currentEmail: string | null | undefined): AccountIsolationContext {
    const email = normalizeAccountEmail(currentEmail);
    const timeline = this.getTimeline(hostAlias);
    const distinct = new Set<string>();
    let hasLogoutBreak = false;
    for (const entry of timeline) {
      if (entry.email) distinct.add(entry.email);
      else hasLogoutBreak = true;
    }
    if (email) distinct.add(email);

    const hasNonZeroOrigin = timeline.length > 0 && timeline[0].sinceMs > 0;
    const isolate = Boolean(email && (distinct.size > 1 || hasLogoutBreak || hasNonZeroOrigin));

    let currentAccountSinceMs: number | null = null;
    if (email && timeline.length > 0) {
      for (let i = timeline.length - 1; i >= 0; i--) {
        if (timeline[i].email === email) {
          currentAccountSinceMs = timeline[i].sinceMs;
          break;
        }
      }
    }

    return {
      email,
      isolate,
      distinctAccountCount: distinct.size,
      currentAccountSinceMs,
      emailAt: (tsMs: number) => this.emailAt(hostAlias, tsMs),
    };
  }

  observeWeeklyPools(
    hostAlias: string,
    email: string | null | undefined,
    requests: PricedUsageRequest[],
    quotaPools: QuotaPoolItem[] | null | undefined,
    now = Date.now(),
    options: { recordTimeline?: boolean } = {},
  ): WeeklyPoolEstimate[] {
    const scope = normalizeAccountEmail(email);
    if (scope && options.recordTimeline !== false) {
      this.recordAccount(hostAlias, scope, now);
    }

    const iso = this.getIsolationContext(hostAlias, scope);
    const weekly = resolveWeeklyQuotaWindow(quotaPools, now, iso);
    const pools = weekly.pools ?? [];
    if (!pools.length) return [];

    const ledger = this.getLedger(hostAlias);
    const hasArgon = pools.some((p) => p.key === "argon");
    const hasCarbon = pools.some((p) => p.key === "carbon");
    let samplesDirty = false;

    const results: WeeklyPoolEstimate[] = [];

    for (const pool of pools) {
      const remFrac = pool.remainingFraction;
      const usedFrac = remFrac != null ? Math.max(0, Math.min(1, 1 - remFrac)) : null;
      const historyId = scope ? `${scope}::${pool.bucketId}` : pool.bucketId;
      const resetTimeMs = pool.resetTimeMs;

      let cycleStartMs =
        resetTimeMs != null && Number.isFinite(resetTimeMs)
          ? resetTimeMs - WEEKLY_DURATION_MS
          : now - WEEKLY_DURATION_MS;

      if (resetTimeMs != null && Number.isFinite(resetTimeMs) && remFrac != null && remFrac < 1) {
        const previous = ledger.samples
          .filter(
            (s) =>
              s.id === historyId &&
              s.active &&
              s.resetTimeMs > cycleStartMs + CYCLE_START_OVERLAP_MS &&
              s.resetTimeMs < resetTimeMs - RESET_TIME_JITTER_MS &&
              Number.isFinite(s.lastAt) &&
              s.lastAt > cycleStartMs &&
              s.lastAt < s.resetTimeMs &&
              s.lastAt <= now,
          )
          .sort((a, b) => b.resetTimeMs - a.resetTimeMs)[0];
        if (previous) cycleStartMs = previous.lastAt;
      }

      const currentIdx =
        resetTimeMs != null && Number.isFinite(resetTimeMs)
          ? ledger.samples.findIndex((s) => s.id === historyId && s.resetTimeMs === resetTimeMs)
          : -1;
      const existing = currentIdx >= 0 ? ledger.samples[currentIdx] : null;
      let baseEvicted = sanitizeEvictedClean(existing?.evictedClean);
      const rawPrevCheckpoints = Array.isArray(existing?.checkpoints)
        ? existing!.checkpoints.filter(
            (cp) =>
              cp &&
              Number.isFinite(cp.atMs) &&
              Number.isFinite(cp.fraction) &&
              Number.isFinite(cp.observedCost) &&
              Number.isFinite(cp.observedTokens) &&
              Number.isFinite(cp.observedRequests),
          )
        : [];
      const prevCheckpoints =
        remFrac != null &&
        rawPrevCheckpoints.length > 0 &&
        remFrac > rawPrevCheckpoints[rawPrevCheckpoints.length - 1].fraction + 0.0004
          ? healRefundedCheckpoints(rawPrevCheckpoints, remFrac)
          : rawPrevCheckpoints;
      const refundHealed = prevCheckpoints.length !== rawPrevCheckpoints.length;
      const lastSavedCp = prevCheckpoints.length ? prevCheckpoints[prevCheckpoints.length - 1] : null;

      let observedCost = 0;
      let observedTokens = 0;
      let count = 0;
      let unpricedCount = 0;
      let windowCostSinceLastCp = 0;

      if (pool.state === "active" && usedFrac != null && usedFrac > 0) {
        for (const r of requests) {
          const reqTokens = (r.inputTokens || 0) + (r.cacheReadTokens || 0) + (r.outputTokens || 0);
          if (reqTokens <= 0) continue;
          if (r.timestampMs == null || !Number.isFinite(r.timestampMs)) continue;
          const billedAt =
            r.timestampMs + (r.durationMs != null && r.durationMs > 0 ? r.durationMs : 0);
          if (billedAt <= cycleStartMs || billedAt > now) continue;
          if (iso.isolate && iso.emailAt(billedAt) !== iso.email) continue;
          const pk = requestQuotaPoolKey(r.model, hasArgon, hasCarbon, r.role);
          if (pk !== pool.key) continue;
          if (r.costUsd == null || !Number.isFinite(r.costUsd)) {
            unpricedCount++;
            continue;
          }
          observedCost += r.costUsd;
          observedTokens += reqTokens;
          count++;
          if (lastSavedCp && billedAt > lastSavedCp.atMs) {
            windowCostSinceLastCp += r.costUsd;
          }
        }
      }

      let activeCheckpoints: QuotaCheckpoint[] = [];
      if (resetTimeMs != null && Number.isFinite(resetTimeMs) && remFrac != null && remFrac < 1) {
        let nextCheckpoints = prevCheckpoints.slice();
        const currentCp: QuotaCheckpoint = {
          atMs: now,
          fraction: remFrac,
          observedCost,
          observedTokens,
          observedRequests: count,
          ...(unpricedCount > 0 ? { unpricedRequests: unpricedCount } : {}),
        };
        if (!lastSavedCp) {
          nextCheckpoints.push(currentCp);
          samplesDirty = true;
        } else {
          const baselineShifted =
            count < lastSavedCp.observedRequests ||
            observedTokens < lastSavedCp.observedTokens ||
            unpricedCount < (lastSavedCp.unpricedRequests ?? 0) ||
            (now >= lastSavedCp.atMs &&
              Math.abs(observedCost - lastSavedCp.observedCost - windowCostSinceLastCp) > 0.05);
          if (baselineShifted) {
            const evalPrev = evaluateCheckpointSegments(prevCheckpoints, baseEvicted, now);
            baseEvicted = {
              hadGap: true,
              delta: evalPrev.delta,
              cost: evalPrev.cost,
              tokens: evalPrev.tokens,
              reqs: evalPrev.reqs,
            };
            nextCheckpoints = [currentCp];
            samplesDirty = true;
          } else if (
            refundHealed ||
            lastSavedCp.fraction - remFrac >= 0.005 ||
            (remFrac < lastSavedCp.fraction &&
              (count > lastSavedCp.observedRequests ||
                unpricedCount > (lastSavedCp.unpricedRequests ?? 0)))
          ) {
            nextCheckpoints.push(currentCp);
            samplesDirty = true;
          }
        }

        if (nextCheckpoints.length > MAX_CHECKPOINTS) {
          const trimCount = nextCheckpoints.length - MAX_CHECKPOINTS;
          const overflow = nextCheckpoints.slice(0, trimCount + 1);
          const evalOverflow = evaluateCheckpointSegments(overflow, baseEvicted, now);
          baseEvicted = {
            hadGap: evalOverflow.hadGap,
            delta: evalOverflow.delta,
            cost: evalOverflow.cost,
            tokens: evalOverflow.tokens,
            reqs: evalOverflow.reqs,
          };
          nextCheckpoints = nextCheckpoints.slice(trimCount);
          samplesDirty = true;
        }

        activeCheckpoints = nextCheckpoints;
        const record: QuotaSampleRecord = {
          id: historyId,
          resetTimeMs,
          active: true,
          lastAt: now,
          evictedClean: baseEvicted,
          checkpoints: activeCheckpoints,
        };
        if (currentIdx >= 0) ledger.samples[currentIdx] = record;
        else ledger.samples.push(record);
      }

      let estimateUsd: number | null = null;
      let hadGap = false;
      let calibratedBySegments = false;
      let calibratedDelta = usedFrac ?? 0;
      let calibratedReqs = count;
      let effectiveCost = observedCost;
      let suspectCrossAccount = false;

      if (usedFrac != null && usedFrac > 0 && remFrac != null) {
        const points = activeCheckpoints.slice();
        const lastPt = points[points.length - 1];
        if (
          !lastPt ||
          lastPt.atMs < now ||
          lastPt.fraction !== remFrac ||
          lastPt.observedRequests !== count ||
          (lastPt.unpricedRequests ?? 0) !== unpricedCount
        ) {
          points.push({
            atMs: now,
            fraction: remFrac,
            observedCost,
            observedTokens,
            observedRequests: count,
            ...(unpricedCount > 0 ? { unpricedRequests: unpricedCount } : {}),
          });
        }

        const seg = evaluateCheckpointSegments(points, baseEvicted, now);
        hadGap = seg.hadGap;

        if (seg.hadGap) {
          if (currentIdx >= 0 && ledger.samples[currentIdx] && !ledger.samples[currentIdx].evictedClean.hadGap) {
            ledger.samples[currentIdx].evictedClean.hadGap = true;
            samplesDirty = true;
          }
          calibratedBySegments = true;
          calibratedDelta = seg.delta;
          calibratedReqs = seg.reqs;
          effectiveCost = seg.cost;
          const validSeg =
            (seg.delta >= MIN_CALIBRATION_DELTA && seg.reqs >= 3 && seg.cost > 0) ||
            (seg.delta >= 0.005 && seg.reqs >= 20 && seg.cost >= 2);
          if (validSeg) {
            estimateUsd = seg.cost / seg.delta;
          }
        } else {
          let settledCost = observedCost;
          let settledReqs = count;
          let settledDelta = usedFrac;
          if (points.length >= 2) {
            const prevPt = points[points.length - 2];
            const curPt = points[points.length - 1];
            const tailZeroFrac =
              curPt.fraction === prevPt.fraction &&
              curPt.observedCost > prevPt.observedCost &&
              now - prevPt.atMs <= SETTLEMENT_LAG_MAX_MS;
            if (
              (tailZeroFrac || seg.deferredTail) &&
              1 - prevPt.fraction >= MIN_CALIBRATION_DELTA &&
              prevPt.observedRequests >= 5 &&
              prevPt.observedCost > 0
            ) {
              settledCost = prevPt.observedCost;
              settledReqs = prevPt.observedRequests;
              settledDelta = 1 - prevPt.fraction;
            }
          }

          calibratedDelta = settledDelta;
          calibratedReqs = settledReqs;
          effectiveCost = settledCost;

          if (settledDelta >= MIN_CALIBRATION_DELTA && settledReqs >= 3 && settledCost > 0) {
            const rawCap = settledCost / settledDelta;
            // Cold-start cross-account pollution guard: e.g. user switched accounts before upgrading
            // so 1% usage on the new account divides $219 of legacy pre-switch spend -> $21,900.
            if (!iso.isolate && settledDelta <= 0.03 && rawCap > SUSPECT_COLD_CAP_USD) {
              suspectCrossAccount = true;
              estimateUsd = null;
            } else {
              estimateUsd = rawCap;
            }
          } else if (!iso.isolate && usedFrac <= 0.03 && observedCost > 100) {
            suspectCrossAccount = true;
          }
        }
      }

      const remainingUsd = estimateUsd != null && remFrac != null ? estimateUsd * remFrac : null;

      results.push({
        key: pool.key,
        label: pool.label,
        bucketId: pool.bucketId,
        remainingFraction: remFrac,
        usedFraction: usedFrac,
        cycleCostUsd: effectiveCost,
        estimateUsd,
        remainingUsd,
        resetTimeMs,
        isolatedByAccount: iso.isolate,
        hadGap,
        calibratedBySegments,
        calibratedDelta,
        calibratedReqs,
        suspectCrossAccount,
      });
    }

    // Prune expired samples older than 30 days
    const pruneCutoff = now - 30 * 86_400_000;
    const beforeLen = ledger.samples.length;
    ledger.samples = ledger.samples.filter((s) => s.lastAt >= pruneCutoff);
    if (ledger.samples.length !== beforeLen) samplesDirty = true;

    if (samplesDirty) {
      this.save();
    }

    return results;
  }
}

export const sharedQuotaTracker = new QuotaTracker();
