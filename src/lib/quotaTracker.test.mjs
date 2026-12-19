import assert from "node:assert/strict";
import test from "node:test";
import { QuotaTracker, requestQuotaPoolKey, resolveWeeklyQuotaWindow } from "./quotaTracker.ts";

function makeMemoryStorage() {
  const map = new Map();
  return {
    getItem(key) {
      return map.has(key) ? map.get(key) : null;
    },
    setItem(key, value) {
      map.set(key, String(value));
    },
  };
}

function makeReq(id, ts, costUsd, model = "gemini-4-neon") {
  return {
    id,
    conversationId: "conv-1",
    model,
    timestampMs: ts,
    durationMs: 1000,
    inputTokens: 100_000,
    cacheReadTokens: 0,
    outputTokens: 10_000,
    status: "success",
    error: "",
    kind: "chat",
    role: "chat",
    costUsd,
  };
}

function makeGeminiPool(remainingFraction, resetTimeMs) {
  return [
    {
      key: "gemini",
      label: "Gemini",
      modelLabels: ["Gemini 4 Neon"],
      window5h: null,
      windowWeekly: {
        bucketId: "gemini_weekly",
        remainingFraction,
        resetTime: new Date(resetTimeMs).toISOString(),
      },
    },
  ];
}

test("switches accounts with strict timeline isolation so old account spend never pollutes new account", () => {
  const tracker = new QuotaTracker(makeMemoryStorage());
  const now = Date.UTC(2026, 11, 16, 4, 30, 0);
  const resetAt = now + 4 * 86_400_000;

  tracker.recordAccount("wsl:Ubuntu-24.04", "old-account@gmail.com", now - 2 * 86_400_000);
  const oldReqs = Array.from({ length: 40 }, (_, i) =>
    makeReq(`old-${i}`, now - 3600_000 - i * 60_000, 5.475),
  );

  const switchAt = now - 10 * 60_000;
  tracker.recordAccount("wsl:Ubuntu-24.04", "new-account@gmail.com", switchAt);
  const newReqs = [
    makeReq("new-1", switchAt + 60_000, 0.5),
    makeReq("new-2", switchAt + 120_000, 0.5),
    makeReq("new-3", switchAt + 180_000, 0.5),
    makeReq("new-4", switchAt + 240_000, 0.5),
  ];

  // Protobuf float32 0.99f -> 0.9900000095367432
  const pools = makeGeminiPool(0.9900000095367432, resetAt);
  const allReqs = [...oldReqs, ...newReqs];

  const iso = tracker.getIsolationContext("wsl:Ubuntu-24.04", "new-account@gmail.com");
  assert.equal(iso.isolate, true);
  const win = resolveWeeklyQuotaWindow(pools, now, iso);
  const matched = allReqs.filter((r) => win.match(r));
  assert.equal(matched.length, 4);

  const est = tracker.observeWeeklyPools(
    "wsl:Ubuntu-24.04",
    "new-account@gmail.com",
    allReqs,
    pools,
    now,
  );
  assert.equal(est.length, 1);
  assert.equal(est[0].isolatedByAccount, true);
  assert.ok(Math.abs(est[0].cycleCostUsd - 2.0) < 0.001);
  assert.ok(est[0].estimateUsd != null && Math.abs(est[0].estimateUsd - 200) < 1);
});

test("isolates ledgers per host (local vs wsl vs ssh)", () => {
  const tracker = new QuotaTracker(makeMemoryStorage());
  const now = Date.UTC(2026, 11, 16, 5, 0, 0);
  tracker.recordAccount("local", "alice@gmail.com", now - 60_000);
  tracker.recordAccount("local", "bob@gmail.com", now);
  tracker.recordAccount("wsl:Ubuntu-24.04", "alice@gmail.com", now - 60_000);

  assert.equal(tracker.getIsolationContext("local", "bob@gmail.com").isolate, true);
  assert.equal(tracker.getIsolationContext("wsl:Ubuntu-24.04", "alice@gmail.com").isolate, false);
});

test("detects external-device consumption gap and calibrates using clean local checkpoint deltas", () => {
  const tracker = new QuotaTracker(makeMemoryStorage());
  const base = Date.UTC(2026, 11, 16, 2, 0, 0);
  const resetAt = base + 5 * 86_400_000;
  tracker.recordAccount("local", "user@gmail.com", base - 86_400_000);

  const est0 = tracker.observeWeeklyPools(
    "local",
    "user@gmail.com",
    [],
    makeGeminiPool(0.8, resetAt),
    base,
  );
  assert.equal(est0[0].hadGap, true);
  assert.equal(est0[0].estimateUsd, null);

  const localReqs = [
    makeReq("r1", base + 60_000, 1.5),
    makeReq("r2", base + 120_000, 1.5),
    makeReq("r3", base + 180_000, 1.5),
    makeReq("r4", base + 240_000, 1.5),
  ];
  const est1 = tracker.observeWeeklyPools(
    "local",
    "user@gmail.com",
    localReqs,
    makeGeminiPool(0.78, resetAt),
    base + 300_000,
  );
  assert.equal(est1[0].hadGap, true);
  assert.equal(est1[0].calibratedBySegments, true);
  assert.ok(est1[0].estimateUsd != null);
  assert.ok(Math.abs(est1[0].estimateUsd - 300) < 1);
  assert.ok(Math.abs(est1[0].remainingUsd - 234) < 1);
});

test("guards against pre-upgrade cross-account cold-start pollution and supports manual baseline reset", () => {
  const tracker = new QuotaTracker(makeMemoryStorage());
  const now = Date.UTC(2026, 11, 16, 4, 30, 0);
  const resetAt = now + 4 * 86_400_000;

  const legacyReqs = Array.from({ length: 40 }, (_, i) =>
    makeReq(`legacy-${i}`, now - 3600_000 - i * 60_000, 5.475),
  );
  const pools = makeGeminiPool(0.99, resetAt);

  const estCold = tracker.observeWeeklyPools(
    "wsl:Ubuntu-24.04",
    "andilibazhu@gmail.com",
    legacyReqs,
    pools,
    now,
  );
  assert.equal(estCold[0].suspectCrossAccount, true);
  assert.equal(estCold[0].estimateUsd, null);

  tracker.resetAccountCalibrationBaseline("wsl:Ubuntu-24.04", "andilibazhu@gmail.com", now + 1000);
  const estReset = tracker.observeWeeklyPools(
    "wsl:Ubuntu-24.04",
    "andilibazhu@gmail.com",
    legacyReqs,
    pools,
    now + 2000,
  );
  assert.equal(estReset[0].isolatedByAccount, true);
  assert.equal(estReset[0].suspectCrossAccount, false);
  assert.equal(estReset[0].cycleCostUsd, 0);
});

test("logout inserts a timeline break so subsequent account does not absorb earlier requests", () => {
  const tracker = new QuotaTracker(makeMemoryStorage());
  const now = Date.UTC(2026, 11, 16, 6, 0, 0);
  tracker.recordLogout("local", now - 60_000);
  tracker.recordAccount("local", "fresh@gmail.com", now);

  const iso = tracker.getIsolationContext("local", "fresh@gmail.com");
  assert.equal(iso.isolate, true);
  assert.equal(iso.emailAt(now - 120_000), "");
  assert.equal(iso.emailAt(now + 1_000), "fresh@gmail.com");
});

test("Gemini Helium routes to gemini quota pool without colliding with carbon", () => {
  assert.equal(requestQuotaPoolKey("Gemini Helium (High)", true, true), "gemini");
  assert.equal(requestQuotaPoolKey("Orchestrator (Helium)", true, true), "gemini");
  assert.equal(requestQuotaPoolKey("gemini-helium-medium", true, true), "gemini");
  assert.equal(requestQuotaPoolKey("Helium (XHigh)", true, true), "gemini");
  assert.equal(requestQuotaPoolKey("Orchestrator (Carbon)", true, true), "carbon");
});

