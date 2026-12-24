import assert from "node:assert/strict";
import test from "node:test";
import {
  accountInitialOf,
  buildHostQuotaCardModel,
  computePopoverPosition,
  formatShortResetCountdown,
  quotaRemainingTone,
  sanitizeInlineAvatarUrl,
} from "./hostQuotaCard.ts";

test("accountInitialOf picks first Unicode grapheme and uppercases ASCII", () => {
  assert.equal(accountInitialOf({ accountName: "alice", email: "b@x.com" }, "本机"), "A");
  assert.equal(accountInitialOf({ accountName: "", email: "dev@example.com" }, "本机"), "D");
  assert.equal(accountInitialOf({ accountName: "小明", email: "x@y.com" }, "本机"), "小");
  assert.equal(accountInitialOf(null, "本机"), "本");
  assert.equal(accountInitialOf(null, ""), "A");
});

test("sanitizeInlineAvatarUrl only accepts safe raster data URLs", () => {
  const png = "data:image/png;base64,iVBORw0KGgo=";
  assert.equal(sanitizeInlineAvatarUrl(png), png);
  assert.equal(sanitizeInlineAvatarUrl("https://lh3.googleusercontent.com/a/abc"), null);
  assert.equal(sanitizeInlineAvatarUrl("data:image/svg+xml;base64,PHN2Zz4="), null);
  assert.equal(sanitizeInlineAvatarUrl("javascript:alert(1)"), null);
});

test("formatShortResetCountdown formats days, hours, minutes, and elapsed reset", () => {
  const now = Date.parse("2026-12-24T12:00:00Z");
  assert.equal(formatShortResetCountdown("2026-12-24T11:59:00Z", now), "已重置");
  assert.equal(formatShortResetCountdown("2026-12-24T12:25:00Z", now), "25m");
  assert.equal(formatShortResetCountdown("2026-12-24T14:15:00Z", now), "2h 15m");
  assert.equal(formatShortResetCountdown("2026-12-27T16:00:00Z", now), "3d 4h");
  assert.equal(formatShortResetCountdown("2026-12-26T12:00:00Z", now), "2d");
});

test("buildHostQuotaCardModel resolves pools, live reset, and fallback models", () => {
  const now = Date.parse("2026-12-24T12:00:00Z");
  const model = buildHostQuotaCardModel(
    {
      accountName: "Alice",
      email: "alice@example.com",
      avatarUrl: "data:image/webp;base64,UklGRg==",
      tierName: "Google AI Ultra",
      models: [],
      quotaPools: [
        {
          key: "gemini",
          label: "Gemini",
          displayName: "Gemini Models",
          window5h: {
            bucketId: "g5",
            window: "5h",
            remainingFraction: 0.72,
            resetTime: "2026-12-24T14:30:00Z",
            isReset: false,
          },
          windowWeekly: {
            bucketId: "gw",
            window: "weekly",
            remainingFraction: 0.12,
            resetTime: "2026-12-28T12:00:00Z",
            isReset: false,
          },
          modelLabels: ["Gemini 4 Neon"],
        },
        {
          key: "claude",
          label: "Claude / GPT",
          displayName: "Claude",
          window5h: {
            bucketId: "c5",
            window: "5h",
            remainingFraction: 0.4,
            resetTime: "2026-12-24T11:00:00Z",
            isReset: false,
          },
          windowWeekly: null,
          modelLabels: [],
        },
      ],
    },
    "本机",
    now,
  );

  assert.equal(model.displayName, "Alice");
  assert.equal(model.avatarUrl, "data:image/webp;base64,UklGRg==");
  assert.equal(model.pools.length, 2);
  assert.equal(model.pools[0].fiveHour?.pct, 72);
  assert.equal(model.pools[0].fiveHour?.resetLabel, "2h 30m");
  assert.equal(model.pools[0].fiveHour?.tone, "ok");
  assert.equal(model.pools[0].weekly?.pct, 12);
  assert.equal(model.pools[0].weekly?.tone, "danger");
  // Past resetTime with fraction < 1 counts as live reset (100%)
  assert.equal(model.pools[1].fiveHour?.pct, 100);
  assert.equal(model.pools[1].fiveHour?.isReset, true);
  assert.equal(model.pools[1].fiveHour?.resetLabel, "已重置");
  assert.equal(model.fallbackModels.length, 0);

  const legacy = buildHostQuotaCardModel(
    {
      accountName: "Bob",
      models: [
        { id: "m1", label: "Model A", remainingFraction: 0.3, resetTime: "2026-12-24T13:00:00Z", disabled: false },
        { id: "m2", label: "Disabled", remainingFraction: 0.5, disabled: true },
      ],
    },
    "SSH-1",
    now,
  );
  assert.equal(legacy.pools.length, 0);
  assert.equal(legacy.fallbackModels.length, 1);
  assert.equal(legacy.fallbackModels[0].pct, 30);
  assert.equal(legacy.fallbackModels[0].tone, quotaRemainingTone(30));

  const creditsOnly = buildHostQuotaCardModel(
    {
      models: [],
      promptCreditsRemaining: 420,
      promptCreditsMonthly: 500,
    },
    "WSL",
    now,
  );
  assert.equal(creditsOnly.credits.length, 1);
  assert.equal(creditsOnly.credits[0].pct, 84);
});

test("computePopoverPosition places right of anchor and clamps within viewport", () => {
  const rightPos = computePopoverPosition(
    { top: 120, left: 200, right: 220, bottom: 140, width: 20, height: 20 },
    { width: 1200, height: 800 },
    { width: 272, height: 220 },
  );
  assert.equal(rightPos.placement, "right");
  assert.equal(rightPos.left, 230);
  assert.equal(rightPos.top, 112);

  // Near bottom edge should clamp top so card stays visible
  const bottomEdgePos = computePopoverPosition(
    { top: 760, left: 200, right: 220, bottom: 780, width: 20, height: 20 },
    { width: 1200, height: 800 },
    { width: 272, height: 220 },
  );
  assert.equal(bottomEdgePos.placement, "right");
  assert.equal(bottomEdgePos.top, 570);

  // Narrow viewport falls back to below anchor
  const narrowPos = computePopoverPosition(
    { top: 100, left: 260, right: 280, bottom: 120, width: 20, height: 20 },
    { width: 320, height: 700 },
    { width: 272, height: 220 },
  );
  assert.equal(narrowPos.placement, "bottom");
  assert.ok(narrowPos.left >= 10 && narrowPos.left + 272 <= 310);
  assert.equal(narrowPos.top, 130);
});
