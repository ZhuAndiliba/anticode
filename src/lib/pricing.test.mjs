import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import {
  collectUnpricedModels,
  mergePricingSources,
  normalizeGeminiCodenameKey,
  normalizePricingKey,
  resolvePricingAlias,
} from "./pricing.ts";

const BUILTIN = [
  {
    model: "gemini-helium",
    input: 1.5,
    cache: 0.075,
    output: 7.5,
    source: "Google AI Pricing",
    verifiedAt: "2026-12-20",
  },
  {
    model: "gemini-4-neon",
    input: 3,
    cache: 0.15,
    output: 15,
    source: "Google AI Pricing",
    verifiedAt: "2026-12-20",
  },
];

test("mergePricingSources applies Custom > Remote > Builtin precedence and exposes new remote models", () => {
  const remoteCatalog = {
    schemaVersion: 1,
    verifiedAt: "2026-12-25",
    usdToCnyRate: 7.3,
    aliases: {
      "gemini-lithium-preview": "gemini-lithium",
      "gemini-helium-medium": "gemini-helium",
    },
    rates: [
      { model: "gemini-4-neon", input: 2.5, cache: 0.125, output: 12.5, source: "Remote" },
      { model: "gemini-lithium", input: 0.8, cache: 0.04, output: 4.0, source: "Remote" },
    ],
  };

  const customRates = [
    { model: "gemini-helium", input: 1.2, cache: 0.06, output: 6.0, updatedAtMs: Date.UTC(2026, 11, 26) },
    { model: "My Internal Model", input: 0.5, cache: 0.02, output: 2.0, updatedAtMs: Date.UTC(2026, 11, 26) },
  ];

  const merged = mergePricingSources({
    builtinRates: BUILTIN,
    builtinVerifiedAt: "2026-12-20",
    builtinUsdToCnyRate: 7.25,
    remoteCatalog,
    customRates,
  });

  assert.equal(merged.remoteLoaded, true);
  assert.equal(merged.verifiedAt, "2026-12-25");
  assert.equal(merged.usdToCnyRate, 7.3);
  assert.equal(merged.customCount, 2);

  const byId = new Map(merged.rates.map((r) => [r.model, r]));
  // Custom beats builtin
  assert.equal(byId.get("gemini-helium")?.origin, "custom");
  assert.equal(byId.get("gemini-helium")?.input, 1.2);
  assert.equal(byId.get("gemini-helium")?.hasFallbackDefault, true);
  // Remote beats builtin
  assert.equal(byId.get("gemini-4-neon")?.origin, "remote");
  assert.equal(byId.get("gemini-4-neon")?.input, 2.5);
  // Brand-new remote model included
  assert.equal(byId.get("gemini-lithium")?.origin, "remote");
  assert.equal(byId.get("gemini-lithium")?.output, 4.0);
  // Brand-new custom model normalized and placed first
  assert.equal(merged.rates[0].model, "my-internal-model");
  assert.equal(byId.get("my-internal-model")?.hasFallbackDefault, false);
});

test("resolvePricingAlias resolves multi-hop aliases and guards against cycles", () => {
  const aliases = {
    "gemini-lithium-fast": "gemini-lithium-v1",
    "gemini-lithium-v1": "gemini-lithium",
    "loop-a": "loop-b",
    "loop-b": "loop-a",
  };

  assert.equal(resolvePricingAlias(["gemini-lithium-fast"], aliases), "gemini-lithium");
  assert.equal(resolvePricingAlias(["unmapped", "gemini-lithium-v1"], aliases), "gemini-lithium");
  assert.equal(resolvePricingAlias(["unknown-model"], aliases), null);
  assert.equal(resolvePricingAlias(["loop-a"], aliases), null);
  assert.equal(normalizePricingKey("  Gemini Helium  "), "gemini-helium");
});

test("collectUnpricedModels summarizes unpriced models sorted by frequency and ignores priced ones", () => {
  const reqs = [
    { model: "gemini-helium-medium", costUsd: 0.05, inputTokens: 1000, cacheReadTokens: 0, outputTokens: 200 },
    { model: "gemini-lithium-pro", costUsd: null, inputTokens: 5000, cacheReadTokens: 1000, outputTokens: 500 },
    { model: "gemini-lithium-pro", costUsd: null, inputTokens: 2000, cacheReadTokens: 0, outputTokens: 300 },
    { model: "claude-nova-6", costUsd: null, inputTokens: 8000, cacheReadTokens: 0, outputTokens: 1000 },
    { model: "unknown", costUsd: null, inputTokens: 100, cacheReadTokens: 0, outputTokens: 10 },
  ];

  const unpriced = collectUnpricedModels(reqs, (r) => normalizePricingKey(r.model || ""));
  assert.deepEqual(unpriced, [
    { key: "gemini-lithium-pro", sampleLabel: "gemini-lithium-pro", requests: 2, tokens: 8800 },
    { key: "claude-nova-6", sampleLabel: "claude-nova-6", requests: 1, tokens: 9000 },
  ]);
});

test("website/pricing.json parses cleanly and provides gemini-helium rate and aliases", () => {
  const json = JSON.parse(
    fs.readFileSync(new URL("../../website/pricing.json", import.meta.url), "utf8"),
  );
  const merged = mergePricingSources({
    builtinRates: [],
    builtinVerifiedAt: "2026-01-01",
    builtinUsdToCnyRate: 7.25,
    remoteCatalog: json,
    customRates: [],
  });
  assert.equal(merged.remoteLoaded, true);
  assert.equal(resolvePricingAlias(["gemini-helium-medium"], merged.aliases), "gemini-helium");
  assert.equal(resolvePricingAlias(["gemini-neon"], merged.aliases), "gemini-4-neon");
  assert.equal(resolvePricingAlias(["gemini-carbon"], merged.aliases), "gemini-4-carbon");
  assert.equal(resolvePricingAlias(["gemini-argon"], merged.aliases), "gemini-4-argon");
  assert.equal(resolvePricingAlias(["gemini-hydrogen"], merged.aliases), "gemini-4-hydrogen");
  assert.equal(resolvePricingAlias(["gemini-helix"], merged.aliases), "gemini-4-helix");
  const helium = merged.rates.find((r) => r.model === "gemini-helium");
  assert.ok(helium);
  assert.equal(helium.input, 1.5);
  assert.equal(helium.cache, 0.075);
  assert.equal(helium.output, 7.5);
});

test("normalizeGeminiCodenameKey matches space-separated and hyphenated Gemini codenames", () => {
  assert.equal(normalizeGeminiCodenameKey("Gemini Neon"), "gemini-4-neon");
  assert.equal(normalizeGeminiCodenameKey("Gemini Neon (Medium)"), "gemini-4-neon");
  assert.equal(normalizeGeminiCodenameKey("gemini-neon"), "gemini-4-neon");
  assert.equal(normalizeGeminiCodenameKey("Gemini Carbon (High)"), "gemini-4-carbon");
  assert.equal(normalizeGeminiCodenameKey("Gemini Argon"), "gemini-4-argon");
  assert.equal(normalizeGeminiCodenameKey("Gemini Hydrogen"), "gemini-4-hydrogen");
  assert.equal(normalizeGeminiCodenameKey("Gemini Helix"), "gemini-4-helix");
  assert.equal(normalizeGeminiCodenameKey("Gemini Helium (Medium)"), "gemini-helium");
  assert.equal(normalizeGeminiCodenameKey("Claude Sonnet 4.5"), null);
});
