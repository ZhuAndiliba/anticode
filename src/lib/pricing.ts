export type PricingRateOrigin = "custom" | "remote" | "builtin";

export type PricingRateLike = {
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

export type RemoteModelPriceRate = {
  model: string;
  input: number;
  cache: number;
  output: number;
  cacheWrite?: number;
  cacheWriteTtl?: string;
  until?: string;
  next?: { input: number; cache: number; output: number };
  source?: string;
  verifiedAt?: string;
};

export type DynamicPricingCatalog = {
  schemaVersion: number;
  verifiedAt: string;
  usdToCnyRate?: number | null;
  aliases?: Record<string, string>;
  rates: RemoteModelPriceRate[];
};

export type PricingCatalogResponse = {
  catalog: DynamicPricingCatalog | null;
  fetchedAtMs: number | null;
  fromCache: boolean;
  sourceUrl: string | null;
  error: string | null;
};

export type CustomModelPriceRate = {
  model: string;
  input: number;
  cache: number;
  output: number;
  updatedAtMs: number;
};

export type EffectiveModelPriceRate = PricingRateLike & {
  origin: PricingRateOrigin;
  hasFallbackDefault?: boolean;
};

export type ResolvedPricingConfig = {
  rates: EffectiveModelPriceRate[];
  aliases: Record<string, string>;
  verifiedAt: string;
  usdToCnyRate: number;
  remoteLoaded: boolean;
  customCount: number;
};

export type UnpricedModelSummary = {
  key: string;
  sampleLabel: string;
  requests: number;
  tokens: number;
};

const MAX_RATE = 10_000;

export function normalizePricingKey(raw = ""): string {
  return String(raw || "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, "-");
}

export function normalizeGeminiCodenameKey(raw = ""): string | null {
  const trimmed = String(raw || "").trim();
  const codename = trimmed.match(
    /^gemini[\s-]+(?:4[\s-]+)?(carbon|argon|neon|hydrogen|helix)(?=[\s(-]|$)/i,
  );
  if (codename) return `gemini-4-${codename[1].toLowerCase()}`;
  if (/^gemini[\s-]+(?:4[\s-]+)?helium(?=[\s(-]|$)/i.test(trimmed)) {
    return "gemini-helium";
  }
  return null;
}

function isValidRateNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= MAX_RATE;
}

export function resolvePricingAlias(
  candidates: readonly string[],
  aliases?: Readonly<Record<string, string>> | null,
): string | null {
  if (!aliases) return null;
  for (const raw of candidates) {
    let cur = normalizePricingKey(raw);
    if (!cur || !Object.prototype.hasOwnProperty.call(aliases, cur)) continue;
    const seen = new Set<string>();
    for (let hop = 0; hop < 3; hop += 1) {
      seen.add(cur);
      const mapped = Object.prototype.hasOwnProperty.call(aliases, cur)
        ? normalizePricingKey(aliases[cur])
        : "";
      if (!mapped) break;
      if (seen.has(mapped)) return null;
      cur = mapped;
    }
    if (cur) return cur;
  }
  return null;
}

export function mergePricingSources(options: {
  builtinRates: readonly PricingRateLike[];
  builtinVerifiedAt: string;
  builtinUsdToCnyRate: number;
  remoteCatalog?: DynamicPricingCatalog | null;
  customRates?: readonly CustomModelPriceRate[] | null;
}): ResolvedPricingConfig {
  const {
    builtinRates,
    builtinVerifiedAt,
    builtinUsdToCnyRate,
    remoteCatalog,
    customRates,
  } = options;

  const byModel = new Map<string, EffectiveModelPriceRate>();
  const order: string[] = [];
  const defaultKeys = new Set<string>();

  const upsert = (rate: EffectiveModelPriceRate) => {
    const key = normalizePricingKey(rate.model);
    if (!key) return;
    if (!byModel.has(key)) {
      order.push(key);
    }
    byModel.set(key, { ...rate, model: key });
  };

  // Tier 3: Built-in rates (always present offline)
  for (const r of builtinRates) {
    const key = normalizePricingKey(r.model);
    if (!key) continue;
    defaultKeys.add(key);
    upsert({ ...r, model: key, origin: "builtin" });
  }

  // Tier 2: Remote pricing.json (overrides builtin + adds new models & aliases)
  const aliases: Record<string, string> = {};
  let remoteLoaded = false;
  let verifiedAt = builtinVerifiedAt;
  let usdToCnyRate = builtinUsdToCnyRate;

  if (remoteCatalog && remoteCatalog.schemaVersion === 1 && Array.isArray(remoteCatalog.rates)) {
    remoteLoaded = true;
    const remoteVerified = String(remoteCatalog.verifiedAt || "").trim();
    if (remoteVerified && remoteVerified >= verifiedAt) {
      verifiedAt = remoteVerified;
    }
    if (
      typeof remoteCatalog.usdToCnyRate === "number" &&
      Number.isFinite(remoteCatalog.usdToCnyRate) &&
      remoteCatalog.usdToCnyRate > 0 &&
      remoteCatalog.usdToCnyRate <= 100
    ) {
      usdToCnyRate = remoteCatalog.usdToCnyRate;
    }
    if (remoteCatalog.aliases && typeof remoteCatalog.aliases === "object") {
      for (const [k, v] of Object.entries(remoteCatalog.aliases)) {
        const nk = normalizePricingKey(k);
        const nv = normalizePricingKey(v);
        if (nk && nv && nk !== nv) {
          aliases[nk] = nv;
        }
      }
    }
    const newlyAddedFromRemote: EffectiveModelPriceRate[] = [];
    for (const r of remoteCatalog.rates) {
      const key = normalizePricingKey(r.model);
      if (
        !key ||
        !isValidRateNumber(r.input) ||
        !isValidRateNumber(r.cache) ||
        !isValidRateNumber(r.output)
      ) {
        continue;
      }
      defaultKeys.add(key);
      const nextRate =
        r.next &&
        isValidRateNumber(r.next.input) &&
        isValidRateNumber(r.next.cache) &&
        isValidRateNumber(r.next.output)
          ? { input: r.next.input, cache: r.next.cache, output: r.next.output }
          : undefined;
      const entry: EffectiveModelPriceRate = {
        model: key,
        input: r.input,
        cache: r.cache,
        output: r.output,
        ...(isValidRateNumber(r.cacheWrite) ? { cacheWrite: r.cacheWrite } : {}),
        ...(r.cacheWriteTtl ? { cacheWriteTtl: r.cacheWriteTtl } : {}),
        ...(r.until ? { until: r.until } : {}),
        ...(nextRate ? { next: nextRate } : {}),
        source: r.source?.trim() || "Remote Pricing Catalog",
        verifiedAt: r.verifiedAt?.trim() || remoteVerified || verifiedAt,
        origin: "remote",
      };
      if (byModel.has(key)) {
        upsert(entry);
      } else {
        newlyAddedFromRemote.push(entry);
      }
    }
    // Prepend brand-new remote models so newly released models are immediately visible at the top
    for (let i = newlyAddedFromRemote.length - 1; i >= 0; i -= 1) {
      const entry = newlyAddedFromRemote[i];
      if (!byModel.has(entry.model)) {
        order.unshift(entry.model);
      }
      byModel.set(entry.model, entry);
    }
  }

  // Tier 1: User local custom overrides (highest priority)
  const customNewKeys: string[] = [];
  let customCount = 0;
  for (const r of customRates ?? []) {
    const key = normalizePricingKey(r.model);
    if (
      !key ||
      !isValidRateNumber(r.input) ||
      !isValidRateNumber(r.cache) ||
      !isValidRateNumber(r.output)
    ) {
      continue;
    }
    customCount += 1;
    const isNew = !byModel.has(key);
    const verifiedDate =
      typeof r.updatedAtMs === "number" && Number.isFinite(r.updatedAtMs) && r.updatedAtMs > 0
        ? new Date(r.updatedAtMs).toISOString().slice(0, 10)
        : verifiedAt;
    byModel.set(key, {
      model: key,
      input: r.input,
      cache: r.cache,
      output: r.output,
      source: "User Custom",
      verifiedAt: verifiedDate,
      origin: "custom",
      hasFallbackDefault: defaultKeys.has(key),
    });
    if (isNew) {
      customNewKeys.push(key);
    }
  }

  const orderedKeys = [...customNewKeys, ...order];
  const rates: EffectiveModelPriceRate[] = [];
  const emitted = new Set<string>();
  for (const key of orderedKeys) {
    if (emitted.has(key)) continue;
    emitted.add(key);
    const item = byModel.get(key);
    if (item) rates.push(item);
  }

  return {
    rates,
    aliases,
    verifiedAt,
    usdToCnyRate,
    remoteLoaded,
    customCount,
  };
}

export function collectUnpricedModels(
  requests: readonly {
    model: string;
    role?: string;
    costUsd: number | null;
    inputTokens: number;
    cacheReadTokens: number;
    outputTokens: number;
  }[],
  keyFn: (req: { model?: string; role?: string }) => string,
): UnpricedModelSummary[] {
  const byKey = new Map<string, UnpricedModelSummary>();
  for (const r of requests) {
    if (r.costUsd !== null) continue;
    const raw = String(r.model || "").trim();
    if (!raw || raw.toLowerCase() === "unknown") continue;
    const key = normalizePricingKey(keyFn({ model: raw, role: r.role }) || raw);
    if (!key || key === "unknown") continue;
    const tokens =
      (Number(r.inputTokens) || 0) +
      (Number(r.cacheReadTokens) || 0) +
      (Number(r.outputTokens) || 0);
    const existing = byKey.get(key);
    if (existing) {
      existing.requests += 1;
      existing.tokens += tokens;
    } else {
      byKey.set(key, {
        key,
        sampleLabel: raw,
        requests: 1,
        tokens,
      });
    }
  }
  return [...byKey.values()].sort(
    (a, b) => b.requests - a.requests || b.tokens - a.tokens || a.key.localeCompare(b.key),
  );
}
