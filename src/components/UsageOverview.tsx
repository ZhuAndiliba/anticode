import { invoke } from "../lib/backend";
import { macDragRegion } from "../lib/platform";
import {
  Activity,
  AlertTriangle,
  ArrowLeft,
  BarChart3,
  Check,
  Coins,
  Copy,
  Cpu,
  Flame,
  LogIn,
  LogOut,
  Maximize2,
  Pencil,
  Plug,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  Settings,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Stethoscope,
  Trash2,
  TrendingUp,
  X,
} from "lucide-solid";
import {
  createEffect,
  createMemo,
  createSignal,
  createUniqueId,
  For,
  onCleanup,
  Show,
} from "solid-js";
import type { Host, QuotaPoolItem, UserQuotaSummary } from "../types";
import { sanitizeInlineAvatarUrl } from "../lib/hostQuotaCard";
import {
  activeRateNumbers,
  annotateCacheAnomalies,
  anomalyBadgeLabel,
  anomalyTooltip,
  distributionModels,
  formatCompactModelName,
  formatCompactNumber,
  formatEventDateTime,
  formatMoney,
  formatResetCountdown,
  formatShortDate,
  modelIdentity,
  OFFICIAL_PRICING_RATES,
  priceRequests,
  pricingKey,
  PRICING_VERIFIED_AT,
  resolveDateRange,
  subscriptionIdentity,
  summarizeRequests,
  USD_TO_CNY_RATE,
  type CacheAnomaly,
  type DateRangePreset,
  type PricedUsageRequest,
  type UsageDashboardData,
  type WeeklyPoolEstimate,
} from "../lib/usageOverview";
import {
  collectUnpricedModels,
  mergePricingSources,
  type CustomModelPriceRate,
  type EffectiveModelPriceRate,
  type PricingCatalogResponse,
} from "../lib/pricing";
import { sharedQuotaTracker } from "../lib/quotaTracker";
import { askConfirm } from "./ConfirmDialog";
import { CustomSelect, type SelectOption } from "./CustomSelect";
import { ICON_SIZE } from "./ui";
import "./UsageOverview.css";
import { commonText, usageOverviewText as zh } from "../locales/zh-CN";
import { copyText } from "../lib/clipboard";

export type ErrorDiagnosis = {
  category: string;
  title: string;
  suggestion: string;
  raw?: string | null;
  occurredAt?: string | null;
};

export type OverviewSubTab = "charts" | "events" | "models";
export type OverviewEventFilter = "all" | "error" | "cache-drop";
export type OverviewModelsMode = "both" | "stats" | "pricing";

export type UsageOverviewProps = {
  embedded?: boolean;
  hosts: Host[];
  initialHost: string;
  isHostOnline: (hostAlias: string) => boolean;
  quotaForHost?: (hostAlias: string) => UserQuotaSummary | null;
  dashboardForHost?: (hostAlias: string) => UsageDashboardData | null;
  onRefreshHostDashboard?: (hostAlias: string, force: boolean) => Promise<UsageDashboardData | null>;
  onRefreshHostQuota?: (hostAlias: string) => Promise<void>;
  activeConversationId?: string | null;
  initialSubTab?: OverviewSubTab;
  initialEventFilter?: OverviewEventFilter;
  initialModelsMode?: OverviewModelsMode;
  cacheKeepaliveEnabled?: boolean;
  autoCompactTokens?: number;
  onToggleCacheKeepalive?: (enabled: boolean) => void;
  onChangeAutoCompactTokens?: (tokens: number) => void;
  lastErrorDiagnosis?: ErrorDiagnosis | null;
  onDismissErrorDiagnosis?: () => void;
  onOpenSettings?: () => void;
  onOpenDiagnostics?: () => void;
  onToggleExpand?: () => void;
  onBack?: () => void;
  onConnect: (hostAlias: string) => void;
  onAccountLogin?: (hostAlias: string) => void;
  onAccountLogout?: (hostAlias: string) => Promise<void> | void;
  accountBusyHost?: string | null;
};

const COMPACT_PRESETS: readonly { label: string; tokens: number }[] = [
  { label: commonText.close, tokens: 0 },
  { label: "256K", tokens: 256_000 },
  { label: "512K", tokens: 512_000 },
  { label: "1M", tokens: 1_000_000 },
];

const [sharedPricingResp, setSharedPricingResp] = createSignal<PricingCatalogResponse | null>(null);
const [sharedCustomRates, setSharedCustomRates] = createSignal<CustomModelPriceRate[]>([]);
const [sharedPricingSyncing, setSharedPricingSyncing] = createSignal(false);
let pricingBootstrapped = false;

async function syncPricingFromBackend(forceRefresh = false): Promise<void> {
  if (sharedPricingSyncing()) return;
  setSharedPricingSyncing(true);
  try {
    const [catalogResp, customList] = await Promise.all([
      invoke<PricingCatalogResponse>("get_pricing_catalog", { forceRefresh }).catch(() => null),
      invoke<CustomModelPriceRate[]>("get_custom_pricing").catch(() => null),
    ]);
    if (catalogResp) setSharedPricingResp(catalogResp);
    if (customList) setSharedCustomRates(customList);
  } finally {
    setSharedPricingSyncing(false);
  }
}

const RANGE_OPTIONS: readonly { value: DateRangePreset; label: string }[] = [
  { value: "weeklyQuota", label: zh.rangeOptionsLabel },
  { value: "today", label: zh.rangeOptionsLabel2 },
  { value: "24h", label: zh.rangeOptionsLabel3 },
  { value: "yesterday", label: zh.rangeOptionsLabel4 },
  { value: "week", label: zh.rangeOptionsLabel5 },
  { value: "month", label: zh.rangeOptionsLabel6 },
  { value: "30d", label: zh.rangeOptionsLabel7 },
  { value: "all", label: zh.rangeOptionsLabel8 },
  { value: "custom", label: commonText.custom },
];

function todayDateStr(offsetDays = 0): string {
  const d = new Date();
  d.setDate(d.getDate() + offsetDays);
  const pad = (v: number) => String(v).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function clampFrac(v: number | null | undefined): number {
  if (v == null || !Number.isFinite(v)) return 0;
  return Math.max(0, Math.min(1, v));
}

function bucketTone(frac: number | null | undefined): "ok" | "warn" | "danger" {
  if (frac == null || !Number.isFinite(frac)) return "ok";
  if (frac < 0.1) return "danger";
  if (frac < 0.25) return "warn";
  return "ok";
}

function cacheTone(pct: number | null | undefined, hasAnomaly: boolean): string {
  if (hasAnomaly) return "drop";
  if (pct == null) return "neutral";
  if (pct >= 75) return "high";
  if (pct > 0 && pct < 40) return "low";
  return "neutral";
}

function SparklineSvg(props: { values: number[]; tone?: "accent" | "success" | "warn" }) {
  const gradId = `ovSpark-${createUniqueId()}`;
  const W = 240;
  const H = 38;
  const padX = 2;
  const padY = 4;

  const geo = createMemo(() => {
    const vals = props.values.length ? props.values : [0, 0];
    const max = Math.max(1e-9, ...vals);
    const hasData = vals.some((v) => v > 0);
    const step = vals.length > 1 ? (W - padX * 2) / (vals.length - 1) : 0;
    const pts = vals.map((v, i) => {
      const x = padX + i * step;
      const y = hasData ? H - padY - (v / max) * (H - padY * 2) : H - padY;
      return { x: Number(x.toFixed(1)), y: Number(y.toFixed(1)) };
    });
    const line = pts.map((p, i) => `${i === 0 ? "M" : "L"} ${p.x} ${p.y}`).join(" ");
    const area = `${line} L ${pts[pts.length - 1].x} ${H} L ${pts[0].x} ${H} Z`;
    return { line, area, hasData };
  });

  return (
    <svg
      class={`ov-spark tone-${props.tone ?? "accent"}`}
      viewBox={`0 0 ${W} ${H}`}
      preserveAspectRatio="none"
      aria-hidden="true"
    >
      <defs>
        <linearGradient id={gradId} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stop-color="currentColor" stop-opacity="0.22" />
          <stop offset="100%" stop-color="currentColor" stop-opacity="0.01" />
        </linearGradient>
      </defs>
      <Show when={geo().hasData}>
        <path d={geo().area} fill={`url(#${gradId})`} />
      </Show>
      <path
        d={geo().line}
        fill="none"
        stroke="currentColor"
        stroke-width="1.8"
        stroke-linejoin="round"
        stroke-linecap="round"
        opacity={geo().hasData ? 0.95 : 0.25}
      />
    </svg>
  );
}

function UsageHeatmap(props: {
  requests: PricedUsageRequest[];
  start: number;
  end: number;
  currency: "USD" | "CNY";
}) {
  const [metric, setMetric] = createSignal<"tokens" | "requests" | "cost">("tokens");
  const totalCells = 371;

  const pad2 = (v: number) => String(v).padStart(2, "0");
  const fmtDate = (d: Date) => `${pad2(d.getMonth() + 1)}/${pad2(d.getDate())}`;
  const fmtTime = (d: Date) => `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  const dayKey = (d: Date) => `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;

  const grid = createMemo(() => {
    const m = metric();
    const fmtVal = (v: number) =>
      m === "cost" ? formatMoney(v, props.currency) : formatCompactNumber(v);
    const metricOf = (r: PricedUsageRequest) =>
      m === "tokens"
        ? (r.inputTokens || 0) + (r.cacheReadTokens || 0) + (r.outputTokens || 0)
        : m === "cost"
          ? r.costUsd || 0
          : 1;

    const rangeEnd = Number.isFinite(props.end) ? props.end : Date.now();
    const rangeStart =
      Number.isFinite(props.start) && props.start < rangeEnd ? props.start : rangeEnd - 86_400_000;
    const spanMs = Math.max(60_000, rangeEnd - rangeStart);
    const spanDays = spanMs / 86_400_000;

    const cells: { key: string; tip: string; level: number }[] = [];
    let ticks: string[] = [];

    if (spanDays >= 365) {
      const days = new Map<string, number>();
      for (const r of props.requests) {
        if (r.timestampMs == null) continue;
        const k = dayKey(new Date(r.timestampMs));
        days.set(k, (days.get(k) ?? 0) + metricOf(r));
      }
      const startD = new Date(rangeEnd);
      startD.setHours(12, 0, 0, 0);
      startD.setDate(startD.getDate() - 364 - startD.getDay());
      const max = Math.max(1e-9, ...days.values());
      for (let i = 0; i < totalCells; i++) {
        const d = new Date(startD);
        d.setDate(startD.getDate() + i);
        const k = dayKey(d);
        const v = days.get(k) ?? 0;
        const level = v > 0 ? Math.max(1, Math.min(4, Math.ceil((v / max) * 4))) : 0;
        cells.push({ key: k, tip: `${k}: ${fmtVal(v)}`, level });
      }
      ticks = [0, 91, 182, 273, 370].map((i) => {
        const d = new Date(startD);
        d.setDate(startD.getDate() + i);
        return fmtDate(d);
      });
    } else {
      const stepMs = spanMs / totalCells;
      const values = new Array<number>(totalCells).fill(0);
      for (const r of props.requests) {
        if (r.timestampMs == null) continue;
        const idx = Math.min(totalCells - 1, Math.max(0, Math.floor((r.timestampMs - rangeStart) / stepMs)));
        values[idx] += metricOf(r);
      }
      const max = Math.max(1e-9, ...values);
      const showTime = spanDays <= 2;
      for (let i = 0; i < totalCells; i++) {
        const s = new Date(rangeStart + i * stepMs);
        const e = new Date(rangeStart + (i + 1) * stepMs);
        const label =
          stepMs >= 86_400_000
            ? dayKey(s)
            : showTime
              ? `${fmtDate(s)} ${fmtTime(s)} - ${fmtTime(e)}`
              : `${fmtDate(s)} ${fmtTime(s)} - ${fmtDate(e)} ${fmtTime(e)}`;
        const v = values[i];
        const level = v > 0 ? Math.max(1, Math.min(4, Math.ceil((v / max) * 4))) : 0;
        cells.push({ key: String(i), tip: `${label}: ${fmtVal(v)}`, level });
      }
      ticks = [0, 92, 185, 278, 370].map((i) => {
        const d = new Date(rangeStart + i * stepMs);
        return showTime ? fmtTime(d) : fmtDate(d);
      });
    }
    return { cells, ticks };
  });

  return (
    <section class="ov-card">
      <div class="ov-card-head">
        <h2>{zh.h2}</h2>
        <div class="ov-seg" role="tablist" aria-label={zh.ariaLabel}>
          <button
            type="button"
            class="ov-seg-btn"
            aria-pressed={metric() === "tokens"}
            onClick={() => setMetric("tokens")}
          >
            Token
          </button>
          <button
            type="button"
            class="ov-seg-btn"
            aria-pressed={metric() === "requests"}
            onClick={() => setMetric("requests")}
          >
            {zh.ovSegBtn}
          </button>
          <button
            type="button"
            class="ov-seg-btn"
            aria-pressed={metric() === "cost"}
            onClick={() => setMetric("cost")}
          >
            {zh.ovSegBtn2}
          </button>
        </div>
      </div>
      <div class="ov-heat">
        <div class="ov-heat-grid">
          <For each={grid().cells}>
            {(cell) => (
              <span
                class="ov-heat-cell"
                data-level={cell.level}
                title={cell.tip}
                aria-label={cell.tip}
              />
            )}
          </For>
        </div>
        <div class="ov-heat-axis">
          <For each={grid().ticks}>{(tick) => <span>{tick}</span>}</For>
        </div>
      </div>
    </section>
  );
}

function ModelHealthTimeline(props: {
  summary: ReturnType<typeof summarizeRequests>;
  start: number;
  end: number;
}) {
  const entries = createMemo(() => props.summary.models.filter((m) => m.requests > 0).slice(0, 8));

  const bucketMap = createMemo(() => {
    const map = new Map<string, { good: number; errors: number; total: number }[]>();
    for (const model of entries()) {
      map.set(
        model.id,
        Array.from({ length: 32 }, () => ({ good: 0, errors: 0, total: 0 })),
      );
    }
    const span = Math.max(1, props.end - props.start);
    for (const r of props.summary.requests) {
      const mid = modelIdentity(r.model).id;
      const buckets = map.get(mid);
      if (!buckets || r.timestampMs == null) continue;
      const idx = Math.min(31, Math.max(0, Math.floor(((r.timestampMs - props.start) / span) * 32)));
      buckets[idx].total++;
      if (r.status === "success") buckets[idx].good++;
      if (r.status === "error") buckets[idx].errors++;
    }
    return map;
  });

  const overallPct = createMemo(() => {
    const denom = props.summary.success + props.summary.errors;
    return denom > 0 ? zh.overallPct(Math.round((props.summary.success / denom) * 100)) : "-";
  });

  return (
    <section class="ov-card">
      <div class="ov-card-head">
        <h2>{zh.h22}</h2>
        <span class="ov-muted">{overallPct()}</span>
      </div>
      <div class="ov-health">
        <Show
          when={entries().length > 0}
          fallback={<div class="ov-empty-inline">{zh.ovEmptyInline}</div>}
        >
          <For each={entries()}>
            {(model) => {
              const buckets = () => bucketMap().get(model.id) ?? [];
              const denom = model.success + model.errors;
              const pctText = denom > 0 ? `${Math.round((model.success / denom) * 100)}%` : "-";
              return (
                <div class="ov-health-row">
                  <span class="ov-label" title={model.id}>
                    {model.id}
                  </span>
                  <div class="ov-health-rail">
                    <For each={buckets()}>
                      {(b) => {
                        const state = !b.total ? "idle" : b.errors > 0 ? "error" : b.good > 0 ? "ok" : "idle";
                        const tip = b.total ? zh.tip(b.good, b.total) : zh.tip2;
                        return <span class="ov-health-cell" data-state={state} title={tip} />;
                      }}
                    </For>
                  </div>
                  <span class="ov-health-pct">{pctText}</span>
                </div>
              );
            }}
          </For>
        </Show>
      </div>
    </section>
  );
}

function DistributionRing(props: {
  metric: "tokens" | "cost";
  total: number | null;
  entries: { id: string; tokens: number; cost: number | null }[];
  currency: "USD" | "CNY";
}) {
  const circumference = 2 * Math.PI * 76;

  const segments = createMemo(() => {
    const total = props.total ?? 0;
    let offset = 0;
    const out: {
      id: string;
      name: string;
      chartIdx: number;
      length: number;
      offset: number;
      tip: string;
    }[] = [];
    props.entries.forEach((m, idx) => {
      const value = props.metric === "cost" ? m.cost ?? 0 : m.tokens;
      if (!(value > 0 && total > 0)) return;
      const share = value / total;
      const length = share * circumference;
      const name = m.id === "__other__" ? zh.name : m.id;
      const valText =
        props.metric === "cost" ? formatMoney(value, props.currency) : formatCompactNumber(value);
      out.push({
        id: m.id,
        name,
        chartIdx: Math.min(idx, 5),
        length,
        offset,
        tip: `${name}: ${valText} (${(share * 100).toFixed(1)}%)`,
      });
      offset += length;
    });
    return out;
  });

  return (
    <figure class="ov-dist-chart">
      <div class="ov-donut">
        <svg viewBox="0 0 200 200" role="img" aria-label={props.metric === "cost" ? zh.svg : zh.svg2}>
          <circle cx="100" cy="100" r="76" fill="none" stroke="var(--bg-hover)" stroke-width="22" />
          <For each={segments()}>
            {(seg) => (
              <circle
                class={`ov-donut-seg ov-chart-${seg.chartIdx}`}
                cx="100"
                cy="100"
                r="76"
                fill="none"
                stroke="var(--ov-chart)"
                stroke-width="22"
                stroke-dasharray={`${seg.length} ${Math.max(0, circumference - seg.length)}`}
                stroke-dashoffset={-seg.offset}
                transform="rotate(-90 100 100)"
              >
                <title>{seg.tip}</title>
              </circle>
            )}
          </For>
        </svg>
        <div class="ov-donut-total">
          <strong>
            {props.metric === "cost"
              ? formatMoney(props.total, props.currency)
              : formatCompactNumber(props.total)}
          </strong>
          <span class="ov-muted">
            {props.metric === "cost" ? zh.ovMuted(props.currency) : "Token"}
          </span>
        </div>
      </div>
    </figure>
  );
}

export function UsageOverview(props: UsageOverviewProps) {
  const [selectedHost, setSelectedHost] = createSignal(
    props.initialHost || props.hosts[0]?.alias || "local",
  );
  const [currency, setCurrency] = createSignal<"USD" | "CNY">("USD");
  const [preset, setPreset] = createSignal<DateRangePreset>("weeklyQuota");
  const [customStart, setCustomStart] = createSignal(todayDateStr(-6));
  const [customEnd, setCustomEnd] = createSignal(todayDateStr(0));
  const [subTab, setSubTab] = createSignal<OverviewSubTab>(props.initialSubTab ?? "charts");
  const [eventFilter, setEventFilter] = createSignal<OverviewEventFilter>(
    props.initialEventFilter ?? "all",
  );
  const [modelsMode, setModelsMode] = createSignal<OverviewModelsMode>(
    props.initialModelsMode ?? "both",
  );
  const [eventQuery, setEventQuery] = createSignal("");
  const [eventModel, setEventModel] = createSignal("all");
  const [eventScope, setEventScope] = createSignal<"all" | "current">("all");
  const [eventLimit, setEventLimit] = createSignal(100);
  const [expandedRowId, setExpandedRowId] = createSignal("");
  const [copiedId, setCopiedId] = createSignal("");

  const [localDashboard, setLocalDashboard] = createSignal<UsageDashboardData | null>(null);
  const [localQuota, setLocalQuota] = createSignal<UserQuotaSummary | null>(null);
  const [loadingDash, setLoadingDash] = createSignal(false);
  const [loadingQuota, setLoadingQuota] = createSignal(false);
  const [dashError, setDashError] = createSignal<string | null>(null);
  const [nowMs, setNowMs] = createSignal(Date.now());
  const [trackerRev, setTrackerRev] = createSignal(0);

  // Custom pricing editor state
  const [priceEditorOpen, setPriceEditorOpen] = createSignal(false);
  const [priceModelDraft, setPriceModelDraft] = createSignal("");
  const [priceInputDraft, setPriceInputDraft] = createSignal("");
  const [priceCacheDraft, setPriceCacheDraft] = createSignal("");
  const [priceOutputDraft, setPriceOutputDraft] = createSignal("");
  const [priceSaving, setPriceSaving] = createSignal(false);
  const [priceError, setPriceError] = createSignal("");

  if (!pricingBootstrapped) {
    pricingBootstrapped = true;
    void syncPricingFromBackend(false);
  }

  let subbarRef: HTMLDivElement | undefined;

  const clockTimer = window.setInterval(() => setNowMs(Date.now()), 30_000);
  onCleanup(() => window.clearInterval(clockTimer));

  createEffect(() => {
    if (props.embedded && props.initialHost) {
      setSelectedHost(props.initialHost);
    }
  });
  createEffect(() => {
    if (props.initialSubTab) setSubTab(props.initialSubTab);
  });
  createEffect(() => {
    if (props.initialEventFilter) setEventFilter(props.initialEventFilter);
  });
  createEffect(() => {
    if (props.initialModelsMode) setModelsMode(props.initialModelsMode);
  });

  const currentHostObj = createMemo(
    () => props.hosts.find((h) => h.alias === selectedHost()) ?? props.hosts[0],
  );
  const isHostOnline = createMemo(() => props.isHostOnline(selectedHost()));

  const dashboard = createMemo(
    () => props.dashboardForHost?.(selectedHost()) ?? localDashboard(),
  );
  const quota = createMemo(
    () => props.quotaForHost?.(selectedHost()) ?? localQuota(),
  );

  async function loadDashboard(host: string, force = false) {
    if (!host) return;
    setLoadingDash(true);
    setDashError(null);
    try {
      const data = props.onRefreshHostDashboard
        ? await props.onRefreshHostDashboard(host, force)
        : await invoke<UsageDashboardData>("get_usage_dashboard", {
            host,
            forceRefresh: force,
          });
      if (selectedHost() === host && data) {
        setLocalDashboard(data);
      }
    } catch (err) {
      if (selectedHost() === host) {
        setDashError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (selectedHost() === host) {
        setLoadingDash(false);
      }
    }
  }

  async function loadQuota(host: string) {
    if (!host || !props.isHostOnline(host)) {
      setLocalQuota(null);
      return;
    }
    setLoadingQuota(true);
    try {
      if (props.onRefreshHostQuota) {
        await props.onRefreshHostQuota(host);
      } else {
        const q = await invoke<UserQuotaSummary>("get_user_quota", { host });
        if (selectedHost() === host) {
          setLocalQuota(q);
        }
      }
    } catch {
      // Keep prior quota if transient error
    } finally {
      if (selectedHost() === host) {
        setLoadingQuota(false);
      }
    }
  }

  createEffect(() => {
    const host = selectedHost();
    if (!props.dashboardForHost?.(host)) {
      void loadDashboard(host, false);
    }
  });

  createEffect(() => {
    const host = selectedHost();
    const online = isHostOnline();
    if (online && !props.quotaForHost?.(host)) {
      void loadQuota(host);
    } else if (!online) {
      setLocalQuota(null);
    }
  });

  const refreshAll = () => {
    const host = selectedHost();
    void loadDashboard(host, true);
    void syncPricingFromBackend(true);
    if (isHostOnline()) {
      void loadQuota(host);
    }
  };

  const effectivePricing = createMemo(() =>
    mergePricingSources({
      builtinRates: OFFICIAL_PRICING_RATES,
      builtinVerifiedAt: PRICING_VERIFIED_AT,
      builtinUsdToCnyRate: USD_TO_CNY_RATE,
      remoteCatalog: sharedPricingResp()?.catalog,
      customRates: sharedCustomRates(),
    }),
  );

  const fmtMoney = (usd: number | null | undefined) =>
    formatMoney(usd, currency(), effectivePricing().usdToCnyRate);

  const pricedRequests = createMemo(() =>
    priceRequests(
      dashboard()?.requests ?? [],
      effectivePricing().rates,
      effectivePricing().aliases,
    ),
  );
  const pricedErrors = createMemo(() =>
    priceRequests(
      dashboard()?.errors ?? [],
      effectivePricing().rates,
      effectivePricing().aliases,
    ),
  );

  const unpricedModels = createMemo(() =>
    collectUnpricedModels(pricedRequests(), pricingKey),
  );

  function openPriceEditor(preset?: { model?: string; input?: number; cache?: number; output?: number }) {
    setPriceModelDraft(preset?.model ?? "");
    setPriceInputDraft(preset?.input != null ? String(preset.input) : "");
    setPriceCacheDraft(preset?.cache != null ? String(preset.cache) : "");
    setPriceOutputDraft(preset?.output != null ? String(preset.output) : "");
    setPriceError("");
    setPriceEditorOpen(true);
  }

  async function handleSaveCustomPrice(e?: Event) {
    e?.preventDefault();
    if (priceSaving()) return;
    const model = priceModelDraft().trim();
    const inputVal = Number(priceInputDraft().trim());
    const cacheRaw = priceCacheDraft().trim();
    const cacheVal = cacheRaw === "" ? 0 : Number(cacheRaw);
    const outputVal = Number(priceOutputDraft().trim());
    if (!model) {
      setPriceError("请填写模型 ID（例如 gemini-helium）。");
      return;
    }
    if (!Number.isFinite(inputVal) || inputVal < 0 || !Number.isFinite(cacheVal) || cacheVal < 0 || !Number.isFinite(outputVal) || outputVal < 0) {
      setPriceError("输入、缓存读取与输出单价必须为不小于 0 的有效数字（美元 / 百万 Token）。");
      return;
    }
    setPriceSaving(true);
    setPriceError("");
    try {
      const updated = await invoke<CustomModelPriceRate[]>("save_custom_pricing_rate", {
        model,
        input: inputVal,
        cache: cacheVal,
        output: outputVal,
      });
      setSharedCustomRates(updated);
      setPriceEditorOpen(false);
    } catch (err) {
      setPriceError(String(err));
    } finally {
      setPriceSaving(false);
    }
  }

  async function handleDeleteCustomPrice(model: string) {
    if (priceSaving()) return;
    setPriceSaving(true);
    setPriceError("");
    try {
      const updated = await invoke<CustomModelPriceRate[]>("delete_custom_pricing_rate", { model });
      setSharedCustomRates(updated);
    } catch (err) {
      setPriceError(String(err));
    } finally {
      setPriceSaving(false);
    }
  }

  const oldestTimestamp = createMemo(() => {
    const reqs = pricedRequests();
    let min: number | null = null;
    for (const r of reqs) {
      if (r.timestampMs != null && (min == null || r.timestampMs < min)) min = r.timestampMs;
    }
    return min;
  });

  const quotaPools = createMemo<QuotaPoolItem[]>(() => quota()?.quotaPools ?? []);
  const currentAccountEmail = createMemo(() => (quota()?.email || "").trim());

  createEffect(() => {
    const host = selectedHost();
    const email = currentAccountEmail();
    if (host && email) {
      sharedQuotaTracker.recordAccount(host, email);
      setTrackerRev((v) => v + 1);
    }
  });

  const accountIsolation = createMemo(() => {
    trackerRev();
    return sharedQuotaTracker.getIsolationContext(selectedHost(), currentAccountEmail());
  });

  const range = createMemo(() =>
    resolveDateRange(preset(), nowMs(), {
      customStart: customStart(),
      customEnd: customEnd(),
      oldestTimestamp: oldestTimestamp(),
      quotaPools: quotaPools(),
      accountFilter: accountIsolation(),
    }),
  );

  const summary = createMemo(() => summarizeRequests(pricedRequests(), range()));
  const anomalies = createMemo(() => annotateCacheAnomalies(summary().requests));
  const distEntries = createMemo(() => distributionModels(summary().models));
  const weeklyEstimates = createMemo<WeeklyPoolEstimate[]>(() => {
    trackerRev();
    return sharedQuotaTracker.observeWeeklyPools(
      selectedHost(),
      currentAccountEmail(),
      pricedRequests(),
      quotaPools(),
      nowMs(),
      { recordTimeline: false },
    );
  });
  const hasSuspectCrossAccount = createMemo(() =>
    weeklyEstimates().some((e) => Boolean(e.suspectCrossAccount)),
  );
  const resetCalibrationBaseline = () => {
    const host = selectedHost();
    const email = currentAccountEmail();
    if (!host || !email) return;
    sharedQuotaTracker.resetAccountCalibrationBaseline(host, email, Date.now());
    setTrackerRev((v) => v + 1);
  };
  const confirmAndResetCalibrationBaseline = async () => {
    const host = selectedHost();
    const email = currentAccountEmail();
    if (!host || !email) return;
    const ok = await askConfirm({
      title: "重置当前账号起算点",
      message:
        "将从此刻起重新统计当前账号的本轮周限额消耗，并清空此前的校准采样点。不会删除任何聊天记录或会话数据，但清空后无法撤销，需要重新使用几次后才能再次推算满额金额。确定重置吗？",
      confirmLabel: "确认重置",
      tone: "warn",
    });
    if (!ok) return;
    resetCalibrationBaseline();
  };
  const estimateByPoolKey = createMemo(() => {
    const m = new Map<string, WeeklyPoolEstimate>();
    for (const est of weeklyEstimates()) m.set(est.key, est);
    return m;
  });

  const planInfo = createMemo(() => subscriptionIdentity(quota()));

  const avgCostPerReq = createMemo(() => {
    const s = summary();
    if (s.cost == null || s.priced <= 0) return null;
    return s.cost / s.priced;
  });

  const rangeSummaryLabel = createMemo(() => {
    const r = range();
    const p = preset();
    if (p === "weeklyQuota") {
      if (r.status === "active" && r.resetTimeMs) {
        return zh.rangeSummaryLabel(formatShortDate(r.start), formatResetCountdown(r.resetTimeMs, nowMs()));
      }
      if (r.status === "unstarted") {
        return zh.rangeSummaryLabel2;
      }
      return zh.rangeSummaryLabel3(formatShortDate(r.start));
    }
    return zh.rangeSummaryLabel4(formatShortDate(r.start), formatShortDate(r.end));
  });

  const weeklyCapSummary = createMemo(() => {
    const calibrated = weeklyEstimates().filter((e) => e.estimateUsd != null);
    if (!calibrated.length) return "";
    return calibrated
      .map(
        (e) =>
          zh.weeklyCapSummary(e.label, formatMoney(e.remainingUsd, currency()), formatMoney(e.estimateUsd, currency())),
      )
      .join(" | ");
  });

  const drillToSubTab = (
    nextTab: OverviewSubTab,
    opts?: { eventStatus?: OverviewEventFilter; modelMode?: OverviewModelsMode },
  ) => {
    setSubTab(nextTab);
    if (opts?.eventStatus) setEventFilter(opts.eventStatus);
    if (opts?.modelMode) setModelsMode(opts.modelMode);
    window.requestAnimationFrame(() => {
      const reduced = document.documentElement.dataset.motionLevel === "reduced" ||
        window.matchMedia("(prefers-reduced-motion: reduce)").matches;
      subbarRef?.scrollIntoView({ behavior: reduced ? "auto" : "smooth", block: "nearest" });
    });
  };

  // Event table filtering
  const scopedBaseRequests = createMemo(() => {
    const reqs = summary().requests;
    if (eventScope() === "current" && props.activeConversationId) {
      return reqs.filter((r) => r.conversationId === props.activeConversationId);
    }
    return reqs;
  });

  const scopedErrorUniverse = createMemo(() => {
    const r = range();
    const allErrs = pricedErrors().filter(
      (e) =>
        e.timestampMs != null &&
        (typeof r.match === "function" ? r.match(e) : e.timestampMs >= r.start && e.timestampMs < r.end),
    );
    if (eventScope() === "current" && props.activeConversationId) {
      return allErrs.filter((e) => e.conversationId === props.activeConversationId);
    }
    return allErrs;
  });

  const availableEventModels = createMemo(() => {
    const set = new Set<string>();
    for (const r of scopedBaseRequests()) {
      if (r.model) set.add(r.model);
    }
    for (const e of scopedErrorUniverse()) {
      if (e.model) set.add(e.model);
    }
    return [...set].sort();
  });

  const hostSelectOptions = createMemo<SelectOption[]>(() =>
    props.hosts.map((h) => ({
      value: h.alias,
      label: `${h.label} (${h.kind === "local" ? commonText.localHost : h.kind === "wsl" ? "WSL" : "SSH"})`,
    })),
  );

  const eventModelOptions = createMemo<SelectOption[]>(() => [
    { value: "all", label: zh.option2 },
    ...availableEventModels().map((m) => ({ value: m, label: m })),
  ]);

  const eventScopeOptions: readonly SelectOption[] = [
    { value: "all", label: zh.option3 },
    { value: "current", label: zh.option4 },
  ];

  const filteredEvents = createMemo(() => {
    const status = eventFilter();
    const base = status === "error" ? scopedErrorUniverse() : scopedBaseRequests();
    const anomMap = anomalies();
    const q = eventQuery().trim().toLowerCase();
    const mFilter = eventModel();

    return base.filter((row) => {
      if (status === "cache-drop" && !anomMap.has(row.id)) return false;
      if (mFilter !== "all" && row.model !== mFilter) return false;
      if (q) {
        const hay = `${row.model} ${row.error} ${row.conversationId} ${row.status}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  });

  const copyErrorText = async (row: PricedUsageRequest) => {
    if (!(await copyText(row.error || ""))) return;
    setCopiedId(row.id);
    window.setTimeout(() => {
      if (copiedId() === row.id) setCopiedId("");
    }, 1800);
  };

  const [avatarImgFailed, setAvatarImgFailed] = createSignal(false);
  const accountAvatarUrl = createMemo(() =>
    avatarImgFailed() ? null : sanitizeInlineAvatarUrl(quota()?.avatarUrl),
  );
  createEffect(() => {
    quota()?.avatarUrl;
    setAvatarImgFailed(false);
  });

  const accountInitial = createMemo(() => {
    const q = quota();
    const raw = (q?.accountName || q?.email || currentHostObj()?.label || "A").trim();
    return raw.slice(0, 1).toUpperCase() || "A";
  });

  return (
    <div class="ov-page" classList={{ "is-embedded": Boolean(props.embedded) }}>
      <div class="ov-content">
        {/* Top Page Header */}
        <header class="ov-header" data-tauri-drag-region={!props.embedded ? macDragRegion() : undefined}>
          <div class="ov-header-left">
            <Show when={!props.embedded && props.onBack}>
              <button type="button" class="ov-back-btn" onClick={() => props.onBack?.()} title={zh.title}>
                <ArrowLeft size={15} />
                <span>{zh.span}</span>
              </button>
            </Show>
            <div class="ov-title-group">
              <h1>{props.embedded ? zh.h1 : zh.h12}</h1>
            </div>
          </div>

          <div class="ov-header-right">
            <Show when={!props.embedded && props.hosts.length > 1}>
              <CustomSelect
                class="ov-select"
                size="md"
                surface="surface"
                ariaLabel={zh.ariaLabel2}
                value={selectedHost()}
                options={hostSelectOptions()}
                onChange={(val) => {
                  setSelectedHost(val);
                  setEventLimit(100);
                  setEventModel("all");
                }}
              />
            </Show>

            <div class="ov-seg" role="group" aria-label={zh.ariaLabel3}>
              <button
                type="button"
                class="ov-seg-btn"
                aria-pressed={currency() === "USD"}
                onClick={() => setCurrency("USD")}
              >
                $
              </button>
              <button
                type="button"
                class="ov-seg-btn"
                aria-pressed={currency() === "CNY"}
                onClick={() => setCurrency("CNY")}
              >
                ¥
              </button>
            </div>

            <Show when={props.embedded && props.onOpenDiagnostics}>
              <button
                type="button"
                class="ov-action-btn ov-icon-only"
                title={zh.title3}
                aria-label={zh.title3}
                onClick={() => props.onOpenDiagnostics?.()}
              >
                <Stethoscope size={14} />
              </button>
            </Show>

            <Show when={props.embedded && props.onToggleExpand}>
              <button
                type="button"
                class="ov-action-btn ov-icon-only"
                title={zh.title4}
                aria-label={zh.title4}
                onClick={() => props.onToggleExpand?.()}
              >
                <Maximize2 size={14} />
              </button>
            </Show>

            <button
              type="button"
              class="ov-action-btn"
              disabled={loadingDash() || loadingQuota()}
              onClick={refreshAll}
              title={zh.title5}
            >
              <RefreshCw size={14} class={loadingDash() || loadingQuota() ? "ov-spin" : ""} />
              <Show when={!props.embedded}>
                <span>{commonText.refresh}</span>
              </Show>
            </button>
          </div>
        </header>

        {/* Active Error Diagnosis Banner */}
        <Show when={props.lastErrorDiagnosis}>
          {(diag) => (
            <div class="ov-diag-alert" role="alert">
              <div class="ov-row">
                <div class="ov-diag-alert-head">
                  <ShieldAlert size={14} />
                  <strong>{diag().title}</strong>
                </div>
                <Show when={props.onDismissErrorDiagnosis}>
                  <button
                    type="button"
                    class="ov-diag-close"
                    aria-label={zh.ariaLabel4}
                    onClick={() => props.onDismissErrorDiagnosis?.()}
                  >
                    <X size={13} />
                  </button>
                </Show>
              </div>
              <div class="ov-muted">{diag().suggestion}</div>
            </div>
          )}
        </Show>

        {/* Degraded / Error Notice */}
        <Show when={dashError() || dashboard()?.degraded || dashboard()?.degradedReason}>
          <div class="ov-warn-banner" role="status">
            <AlertTriangle size={15} />
            <span>
              {dashError() ||
                dashboard()?.degradedReason ||
                zh.span4}
            </span>
          </div>
        </Show>

        {/* Top Quota Hub Banner */}
        <section class="ov-card ov-quota-banner">
          <div class="ov-card-head ov-quota-head">
            <div class="ov-acct-head">
              <span
                class="ov-acct-avatar"
                classList={{ "has-image": Boolean(accountAvatarUrl()) }}
                data-plan={planInfo().style}
              >
                <Show when={accountAvatarUrl()} fallback={accountInitial()}>
                  {(src) => (
                    <img
                      class="ov-acct-avatar-img"
                      src={src()}
                      alt=""
                      draggable={false}
                      onError={() => setAvatarImgFailed(true)}
                    />
                  )}
                </Show>
              </span>
              <div class="ov-acct-info">
                <div class="ov-acct-name-row">
                  <strong>
                    {quota()?.accountName || currentHostObj()?.label || selectedHost()}
                  </strong>
                  <span class="ov-plan-badge" data-plan={planInfo().style}>
                    <Sparkles size={13} />
                    <span>{planInfo().label}</span>
                  </span>
                </div>
                <span class="ov-muted">
                  {quota()?.email ||
                    (isHostOnline() ? zh.ovMuted2 : zh.ovMuted3)}
                </span>
              </div>
            </div>

            <div class="ov-quota-head-actions">
              <Show
                when={isHostOnline()}
                fallback={
                  <button
                    type="button"
                    class="ov-primary-btn"
                    onClick={() => props.onConnect(selectedHost())}
                  >
                    <Plug size={14} />
                    <span>{zh.span5}</span>
                  </button>
                }
              >
                <Show
                  when={Boolean(quota()?.accountName || quota()?.email)}
                  fallback={
                    <button
                      type="button"
                      class="ov-primary-btn"
                      disabled={props.accountBusyHost === selectedHost()}
                      onClick={() => props.onAccountLogin?.(selectedHost())}
                    >
                      <LogIn size={14} />
                      <span>登录 Google 账号</span>
                    </button>
                  }
                >
                  <span class="ov-live-dot-pill">
                    <span class="ov-live-dot" />
                    <span>{zh.span6}</span>
                  </span>
                  <Show when={props.onAccountLogin}>
                    <button
                      type="button"
                      class="ov-acct-btn"
                      disabled={props.accountBusyHost === selectedHost()}
                      title="切换或重新登录 Google 账号"
                      onClick={() => props.onAccountLogin?.(selectedHost())}
                    >
                      <LogIn size={13} />
                      <span>切换账号</span>
                    </button>
                  </Show>
                  <Show when={props.onAccountLogout}>
                    <button
                      type="button"
                      class="ov-acct-btn is-danger"
                      disabled={props.accountBusyHost === selectedHost()}
                      title="退出当前主机的 Google 登录态"
                      onClick={() => void props.onAccountLogout?.(selectedHost())}
                    >
                      <LogOut size={13} />
                      <span>登出</span>
                    </button>
                  </Show>
                </Show>
              </Show>
            </div>
          </div>

          <Show when={Boolean(currentAccountEmail()) && hasSuspectCrossAccount()}>
            <div class="ov-calibration-warn" role="status">
              <div class="ov-calibration-warn-main">
                <AlertTriangle size={ICON_SIZE.sm} />
                <span>
                  检测到本轮周限额消耗与剩余比例存在偏差，疑似包含切号前旧账号的本地记录。
                </span>
              </div>
              <button
                type="button"
                class="ov-calibration-warn-btn"
                onClick={() => void confirmAndResetCalibrationBaseline()}
              >
                <RotateCcw size={ICON_SIZE.xs} />
                <span>重置本轮起算点</span>
              </button>
            </div>
          </Show>

          <Show
            when={quotaPools().length > 0}
            fallback={
              <div class="ov-quota-empty">
                {isHostOnline()
                  ? loadingQuota()
                    ? zh.ovQuotaEmpty
                    : zh.ovQuotaEmpty2
                  : zh.ovQuotaEmpty3}
              </div>
            }
          >
            <div class="ov-quota-hub-grid">
              <For each={quotaPools()}>
                {(pool) => {
                  const est = () => estimateByPoolKey().get(pool.key);
                  const f5h = () => pool.window5h?.remainingFraction;
                  const fWk = () => pool.windowWeekly?.remainingFraction;
                  const r5h = () => {
                    const raw = pool.window5h?.resetTime;
                    return raw ? formatResetCountdown(Date.parse(raw), nowMs()) : "";
                  };
                  const rWk = () => {
                    const raw = pool.windowWeekly?.resetTime;
                    return raw ? formatResetCountdown(Date.parse(raw), nowMs()) : "";
                  };
                  return (
                    <div class="ov-quota-pool">
                      <div class="ov-row">
                        <strong class="ov-pool-title">{pool.label}</strong>
                        <span class="ov-muted">{pool.modelLabels.length}{zh.ovMuted4}</span>
                      </div>
                      <div class="ov-quota-pool-cols">
                        <div class="ov-quota-bucket">
                          <div class="ov-row">
                            <span class="ov-muted">{zh.ovMuted5}</span>
                            <span class="ov-num-strong">
                              {f5h() == null ? "-" : `${(clampFrac(f5h()) * 100).toFixed(1)}%`}
                            </span>
                          </div>
                          <div class="ov-bar">
                            <div
                              class="ov-fill"
                              data-tone={bucketTone(f5h())}
                              style={{ width: `${clampFrac(f5h()) * 100}%` }}
                            />
                          </div>
                          <span class="ov-bucket-sub">{r5h() || zh.ovBucketSub}</span>
                        </div>
                        <div class="ov-quota-bucket">
                          <div class="ov-row">
                            <span class="ov-muted">{zh.ovMuted6}</span>
                            <span class="ov-num-strong">
                              {fWk() == null ? "-" : `${(clampFrac(fWk()) * 100).toFixed(1)}%`}
                            </span>
                          </div>
                          <div class="ov-bar">
                            <div
                              class="ov-fill"
                              data-tone={bucketTone(fWk())}
                              style={{ width: `${clampFrac(fWk()) * 100}%` }}
                            />
                          </div>
                          <span class="ov-bucket-sub">{rWk() || zh.ovBucketSub2}</span>
                        </div>
                      </div>
                      <div class="ov-quota-pool-est">
                        <span class="ov-est-label">
                          <Coins size={12} />
                          <span>{zh.span7}</span>
                        </span>
                        <span
                          class="ov-num"
                          title={(() => {
                            const e = est();
                            if (!e) return zh.ovNum2;
                            if (e.estimateUsd != null) {
                              const pct = ((e.calibratedDelta ?? e.usedFraction ?? 0) * 100).toFixed(1);
                              if (e.calibratedBySegments) {
                                return `基于 ${e.calibratedReqs ?? 0} 笔干净增量请求（${formatMoney(e.cycleCostUsd, currency())} / ${pct}%）分段差分校准，推算满额约 ${formatMoney(e.estimateUsd, currency())}`;
                              }
                              return zh.ovNum(
                                formatMoney(e.cycleCostUsd, currency()),
                                pct,
                                formatMoney(e.estimateUsd, currency()),
                              );
                            }
                            if (e.suspectCrossAccount) {
                              return "当前本轮消耗金额与剩余比例严重失衡，疑似包含切号前旧账号在本地库的历史记录；可点击上方提示条中的「重置本轮起算点」从此刻起仅统计当前账号。";
                            }
                            if (e.hadGap) {
                              const segPct = ((e.calibratedDelta ?? 0) * 100).toFixed(1);
                              return `检测到跨设备或切号观测缺口，正收集本机干净增量（已采 ${segPct}%），满 1% 后自动校准`;
                            }
                            return zh.ovNum2;
                          })()}
                        >
                          {(() => {
                            const e = est();
                            if (!e) return zh.ovNum5;
                            if (e.estimateUsd != null) {
                              return zh.ovNum3(
                                formatMoney(e.remainingUsd, currency()),
                                formatMoney(e.estimateUsd, currency()),
                              );
                            }
                            if (e.suspectCrossAccount) {
                              return "疑似含旧账号记录（待重置起点）";
                            }
                            if (e.hadGap) {
                              const segPct = ((e.calibratedDelta ?? 0) * 100).toFixed(1);
                              return e.cycleCostUsd > 0
                                ? `增量校准中（${segPct}% / ${formatMoney(e.cycleCostUsd, currency())}）`
                                : "跨设备/切号后待增量校准";
                            }
                            return e.cycleCostUsd > 0
                              ? zh.ovNum4(formatMoney(e.cycleCostUsd, currency()))
                              : zh.ovNum5;
                          })()}
                        </span>
                      </div>
                    </div>
                  );
                }}
              </For>
            </div>
            <Show
              when={
                Boolean(currentAccountEmail()) &&
                isHostOnline() &&
                !hasSuspectCrossAccount()
              }
            >
              <div class="ov-quota-calibration-foot">
                <span class="ov-quota-calibration-note">
                  周限额估算基于当前账号本轮采样自动校准
                </span>
                <button
                  type="button"
                  class="ov-baseline-link"
                  title="手动重置当前账号的本轮周限额起算点（需二次确认，不删除会话数据）"
                  onClick={() => void confirmAndResetCalibrationBaseline()}
                >
                  <RotateCcw size={ICON_SIZE.xs} />
                  <span>重置本轮起算点</span>
                </button>
              </div>
            </Show>
          </Show>

          {/* Compact Cache Keepalive & Auto-Compact Quick Config Bar */}
          <Show when={props.onToggleCacheKeepalive || props.onChangeAutoCompactTokens}>
            <div class="ov-quick-config">
              <Show when={props.onToggleCacheKeepalive}>
                <label class="ov-quick-toggle" title={zh.title6}>
                  <Flame size={13} />
                  <span>{zh.span8}</span>
                  <input
                    type="checkbox"
                    checked={Boolean(props.cacheKeepaliveEnabled)}
                    onChange={(e) => props.onToggleCacheKeepalive?.(e.currentTarget.checked)}
                  />
                </label>
              </Show>
              <Show when={props.onChangeAutoCompactTokens}>
                <div class="ov-quick-compact">
                  <span class="ov-muted">{zh.ovMuted7}</span>
                  <div class="ov-seg" role="group" aria-label={zh.ovMuted7}>
                    <For each={COMPACT_PRESETS}>
                      {(p) => (
                        <button
                          type="button"
                          class="ov-seg-btn"
                          aria-pressed={(props.autoCompactTokens ?? 0) === p.tokens}
                          onClick={() => props.onChangeAutoCompactTokens?.(p.tokens)}
                        >
                          {p.label}
                        </button>
                      )}
                    </For>
                  </div>
                </div>
              </Show>
              <Show when={props.onOpenSettings}>
                <button
                  type="button"
                  class="ov-drill-btn"
                  title={zh.title7}
                  onClick={() => props.onOpenSettings?.()}
                >
                  <Settings size={12} />
                  <span>{zh.span9}</span>
                </button>
              </Show>
            </div>
          </Show>
        </section>

        {/* Time Range Toolbar */}
        <div class="ov-range-bar">
          <div class="ov-range-controls">
            <div class="ov-seg ov-seg-wrap" role="tablist" aria-label={zh.ariaLabel5}>
              <For each={RANGE_OPTIONS}>
                {(opt) => (
                  <button
                    type="button"
                    class="ov-seg-btn"
                    aria-pressed={preset() === opt.value}
                    onClick={() => setPreset(opt.value)}
                  >
                    {opt.label}
                  </button>
                )}
              </For>
            </div>
            <Show when={preset() === "custom"}>
              <div class="ov-custom-dates">
                <input
                  type="date"
                  class="ov-date-input"
                  value={customStart()}
                  onChange={(e) => setCustomStart(e.currentTarget.value)}
                />
                <span class="ov-muted">{zh.ovMuted8}</span>
                <input
                  type="date"
                  class="ov-date-input"
                  value={customEnd()}
                  onChange={(e) => setCustomEnd(e.currentTarget.value)}
                />
              </div>
            </Show>
          </div>
          <div class="ov-range-meta">
            <Show when={preset() === "weeklyQuota" && accountIsolation().isolate}>
              <span
                class="ov-acct-iso-badge"
                title={
                  accountIsolation().currentAccountSinceMs
                    ? `已开启多账号隔离：本轮周限额仅统计 ${currentAccountEmail()} 自 ${formatShortDate(accountIsolation().currentAccountSinceMs!)} 起的请求`
                    : `已开启多账号隔离：仅统计当前账号 ${currentAccountEmail()} 在线时段的请求`
                }
              >
                <ShieldCheck size={12} />
                <span>仅计当前账号</span>
              </span>
            </Show>
            <span class="ov-muted ov-range-note">{rangeSummaryLabel()}</span>
          </div>
        </div>

        {/* 3 Sparkline KPI Cards */}
        <div class="ov-metrics">
          {/* Card 1: Requests */}
          <article class="ov-card ov-metric">
            <div class="ov-row ov-muted">
              <span>{zh.span10}</span>
              <Activity size={16} />
            </div>
            <div class="ov-value">{summary().requests.length.toLocaleString()}</div>
            <div class="ov-metric-detail">
              <span>{zh.span11}{summary().success.toLocaleString()}</span>
              <button
                type="button"
                class="ov-drill-btn"
                data-tone={summary().errors > 0 ? "danger" : undefined}
                onClick={() => drillToSubTab("events", { eventStatus: "error" })}
                title={zh.title8}
              >
                <span>{zh.span12}{summary().errors.toLocaleString()}</span>
                <Show when={summary().retries > 0}>
                  <span>{zh.span13}{summary().retries})</span>
                </Show>
                <span>▾</span>
              </button>
            </div>
            <SparklineSvg values={summary().points.map((p) => p.requests)} tone="accent" />
          </article>

          {/* Card 2: Total Tokens & Cache Hit */}
          <article class="ov-card ov-metric">
            <div class="ov-row ov-muted">
              <span>{zh.span14}</span>
              <TrendingUp size={16} />
            </div>
            <div class="ov-value" title={summary().tokens.toLocaleString()}>
              {formatCompactNumber(summary().tokens)}
            </div>
            <div class="ov-metric-detail">
              <span>
                {zh.span15}{formatCompactNumber(summary().inputTokens)}{zh.span16}{" "}
                {formatCompactNumber(summary().outputTokens)}
              </span>
              <span
                class="ov-cache-hit"
                data-tone={cacheTone(summary().cacheHitPercent, false)}
                title={zh.title9(formatCompactNumber(summary().cacheReadTokens))}
              >
                {zh.ovCacheHit}{" "}
                {summary().cacheHitPercent == null
                  ? "-"
                  : `${summary().cacheHitPercent!.toFixed(1)}%`}
              </span>
              <Show when={anomalies().size > 0}>
                <button
                  type="button"
                  class="ov-drill-btn"
                  data-tone="danger"
                  onClick={() => drillToSubTab("events", { eventStatus: "cache-drop" })}
                  title={zh.title10}
                >
                  {anomalies().size}{zh.ovDrillBtn}
                </button>
              </Show>
            </div>
            <SparklineSvg values={summary().points.map((p) => p.tokens)} tone="success" />
          </article>

          {/* Card 3: Estimated Cost */}
          <article class="ov-card ov-metric">
            <div class="ov-row ov-muted">
              <span>{zh.span17}</span>
              <Coins size={16} />
            </div>
            <div class="ov-value">{fmtMoney(summary().cost)}</div>
            <div class="ov-metric-detail">
              <span>{zh.span18}{fmtMoney(avgCostPerReq())}</span>
              <Show when={unpricedModels().length > 0}>
                <button
                  type="button"
                  class="ov-drill-btn"
                  data-tone="warn"
                  onClick={() => drillToSubTab("models", { modelMode: "pricing" })}
                  title="存在尚未配置单价的新模型，点击去配置或同步远端单价"
                >
                  {unpricedModels().length} 个模型未定价
                </button>
              </Show>
              <button
                type="button"
                class="ov-drill-btn"
                onClick={() => drillToSubTab("models", { modelMode: "pricing" })}
                title={zh.title11}
              >
                {zh.ovDrillBtn2}
              </button>
            </div>
            <Show when={weeklyCapSummary()}>
              <div class="ov-metric-subline" title={weeklyCapSummary()}>
                {weeklyCapSummary()}
              </div>
            </Show>
            <SparklineSvg values={summary().points.map((p) => p.cost)} tone="warn" />
          </article>
        </div>

        {/* Sub-tabs Bar */}
        <div class="ov-subbar" ref={subbarRef}>
          <div class="ov-seg" role="tablist" aria-label={zh.ariaLabel6}>
            <button
              type="button"
              class="ov-seg-btn"
              aria-pressed={subTab() === "charts"}
              onClick={() => setSubTab("charts")}
            >
              <BarChart3 size={13} />
              <span>{zh.span19}</span>
            </button>
            <button
              type="button"
              class="ov-seg-btn"
              aria-pressed={subTab() === "events"}
              onClick={() => setSubTab("events")}
            >
              <Activity size={13} />
              <span>{zh.span20}</span>
              <Show when={summary().errors > 0}>
                <span class="ov-err-pill">{summary().errors}</span>
              </Show>
            </button>
            <button
              type="button"
              class="ov-seg-btn"
              aria-pressed={subTab() === "models"}
              onClick={() => setSubTab("models")}
            >
              <Cpu size={13} />
              <span>{zh.span21}</span>
            </button>
          </div>
          <span class="ov-muted">
            {zh.ovMuted9}{effectivePricing().verifiedAt}
            {effectivePricing().remoteLoaded ? " · 远端已同步" : ""}
            {effectivePricing().customCount > 0 ? ` · ${effectivePricing().customCount} 项自定义` : ""}）
          </span>
        </div>

        {/* Sub-tab 1: Charts (Heatmap + Health Timeline + Dual Donuts) */}
        <Show when={subTab() === "charts"}>
          <div class="ov-stack">
            <UsageHeatmap
              requests={summary().requests}
              start={range().start}
              end={range().end}
              currency={currency()}
            />

            <ModelHealthTimeline
              summary={summary()}
              start={range().start}
              end={range().end}
            />

            <section class="ov-card">
              <div class="ov-card-head">
                <h2>{zh.h23}</h2>
                <span class="ov-muted">{zh.ovMuted10}</span>
              </div>
              <div class="ov-distribution">
                <div class="ov-dist-charts">
                  <DistributionRing
                    metric="tokens"
                    total={summary().tokens}
                    entries={distEntries()}
                    currency={currency()}
                  />
                  <DistributionRing
                    metric="cost"
                    total={summary().cost}
                    entries={distEntries()}
                    currency={currency()}
                  />
                </div>
                <Show
                  when={summary().requests.length > 0}
                  fallback={<div class="ov-empty-inline">{zh.ovEmptyInline}</div>}
                >
                  <div class="ov-dist-legend">
                    <div class="ov-dist-legend-row ov-muted">
                      <span>{zh.span22}</span>
                      <span>Token</span>
                      <span>{zh.ovSegBtn2}</span>
                    </div>
                    <For each={distEntries()}>
                      {(item, idx) => (
                        <div class={`ov-dist-legend-row ov-chart-${Math.min(idx(), 5)}`}>
                          <span class="ov-dist-model">
                            <span class="ov-donut-dot" aria-hidden="true" />
                            <span
                              class="ov-label"
                              title={item.id === "__other__" ? zh.name : item.id}
                            >
                              {item.id === "__other__" ? zh.name : item.id}
                            </span>
                          </span>
                          <span class="ov-num" title={item.tokens.toLocaleString()}>
                            {formatCompactNumber(item.tokens)}
                          </span>
                          <span class="ov-num">{formatMoney(item.cost, currency())}</span>
                        </div>
                      )}
                    </For>
                  </div>
                </Show>
              </div>
            </section>
          </div>
        </Show>

        {/* Sub-tab 2: Unified Requests & Errors Stream */}
        <Show when={subTab() === "events"}>
          <div class="ov-stack">
            <div class="ov-toolbar">
              <div class="ov-seg" role="tablist" aria-label={zh.ariaLabel7}>
                <button
                  type="button"
                  class="ov-seg-btn"
                  aria-pressed={eventFilter() === "all"}
                  onClick={() => {
                    setEventFilter("all");
                    setEventLimit(100);
                  }}
                >
                  {zh.ovSegBtn3}{scopedBaseRequests().length})
                </button>
                <button
                  type="button"
                  class="ov-seg-btn"
                  aria-pressed={eventFilter() === "error"}
                  onClick={() => {
                    setEventFilter("error");
                    setEventLimit(100);
                  }}
                >
                  {zh.ovSegBtn4}{scopedErrorUniverse().length})
                </button>
                <button
                  type="button"
                  class="ov-seg-btn"
                  aria-pressed={eventFilter() === "cache-drop"}
                  onClick={() => {
                    setEventFilter("cache-drop");
                    setEventLimit(100);
                  }}
                >
                  {zh.ovSegBtn5}{anomalies().size})
                </button>
              </div>

              <div class="ov-search">
                <Search size={14} />
                <input
                  type="search"
                  placeholder={zh.placeholder}
                  value={eventQuery()}
                  onInput={(e) => setEventQuery(e.currentTarget.value)}
                />
              </div>

              <CustomSelect
                class="ov-select"
                size="md"
                surface="surface"
                ariaLabel={zh.ariaLabel8}
                value={eventModel()}
                options={eventModelOptions()}
                onChange={(val) => setEventModel(val)}
              />

              <Show when={props.activeConversationId}>
                <CustomSelect
                  class="ov-select"
                  size="md"
                  surface="surface"
                  ariaLabel={zh.ariaLabel9}
                  value={eventScope()}
                  options={eventScopeOptions}
                  onChange={(val) => setEventScope(val as "all" | "current")}
                />
              </Show>
            </div>

            <div class="ov-card ov-table-wrap">
              <table class="ov-table ov-requests-table">
                <thead>
                  <tr>
                    <th style={{ width: "126px" }}>{zh.th}</th>
                    <th style={{ width: "168px" }}>{zh.span22}</th>
                    <th style={{ width: "68px" }}>{zh.th2}</th>
                    <th class="numeric" style={{ width: "98px" }}>
                      {zh.numeric}
                    </th>
                    <th class="numeric" style={{ width: "74px" }}>
                      {zh.numeric2}
                    </th>
                    <th class="numeric" style={{ width: "80px" }}>
                      {zh.numeric3}
                    </th>
                    <th class="numeric" style={{ width: "88px" }}>
                      {zh.numeric4}
                    </th>
                    <th class="numeric" style={{ width: "70px" }}>
                      {zh.numeric5}
                    </th>
                    <th class="numeric" style={{ width: "72px" }}>
                      {zh.ovSegBtn2}
                    </th>
                  </tr>
                </thead>
                <tbody>
                  <For each={filteredEvents().slice(0, eventLimit())}>
                    {(row) => {
                      const anomaly = (): CacheAnomaly | undefined =>
                        eventFilter() === "error" ? undefined : anomalies().get(row.id);
                      const hasErr = () => Boolean(row.error && row.error.trim());
                      const canExpand = () => hasErr() || Boolean(anomaly());
                      const isExpanded = () => expandedRowId() === row.id;
                      const showDiag = () =>
                        Boolean(anomaly()) && (eventFilter() === "cache-drop" || isExpanded());
                      const showErr = () =>
                        hasErr() && (eventFilter() === "error" || isExpanded());

                      return (
                        <>
                          <tr
                            class={anomaly() ? "ov-cache-drop-row" : undefined}
                            style={canExpand() ? { cursor: "pointer" } : undefined}
                            onClick={() => {
                              if (!canExpand()) return;
                              setExpandedRowId((cur) => (cur === row.id ? "" : row.id));
                            }}
                          >
                            <td class="ov-muted ov-date">{formatEventDateTime(row.timestampMs)}</td>
                            <td title={row.model}>
                              <span class="ov-model-cell">
                                {formatCompactModelName(row.model)}
                              </span>
                              <Show when={row.kind === "compaction"}>
                                <span
                                  class="ov-compaction-tag"
                                  title={zh.title12}
                                >
                                  {zh.ovCompactionTag}
                                </span>
                              </Show>
                            </td>
                            <td>
                              <span class="ov-status" data-state={row.status}>
                                <span class="ov-status-dot" />
                                <span>
                                  {row.status === "success"
                                    ? zh.span23
                                    : row.status === "error"
                                      ? commonText.error
                                      : zh.span25}
                                </span>
                              </span>
                            </td>
                            <td
                              class="numeric"
                              title={
                                row.ttftMs != null && row.streamingMs != null
                                  ? zh.numeric6(row.tps ?? "-", (row.ttftMs / 1000).toFixed(2), (row.streamingMs / 1000).toFixed(2), ((row.durationMs || 0) / 1000).toFixed(2))
                                  : undefined
                              }
                            >
                              <div>{row.tps == null ? "-" : `${row.tps} tok/s`}</div>
                              <div class="ov-muted">
                                {row.ttftMs == null ? "-" : `${(row.ttftMs / 1000).toFixed(1)}s`}
                              </div>
                            </td>
                            <td class="numeric">{formatCompactNumber(row.inputTokens)}</td>
                            <td class="numeric">{formatCompactNumber(row.cacheReadTokens)}</td>
                            <td
                              class="numeric"
                              title={anomaly() ? anomalyTooltip(anomaly()!) : undefined}
                            >
                              <span
                                class="ov-cache-hit"
                                data-tone={cacheTone(row.cacheHitPercent, Boolean(anomaly()))}
                              >
                                {row.cacheHitPercent == null
                                  ? "-"
                                  : `${row.cacheHitPercent.toFixed(1)}%`}
                              </span>
                              <Show when={anomaly()}>
                                <div>
                                  <span class="ov-cache-drop-tag">
                                    {anomalyBadgeLabel(anomaly()!)}
                                  </span>
                                </div>
                              </Show>
                            </td>
                            <td class="numeric">{formatCompactNumber(row.outputTokens)}</td>
                            <td class="numeric">
                              <span
                                class="ov-cost-val"
                                data-high={row.costUsd != null && row.costUsd >= 1 ? "true" : undefined}
                              >
                                {formatMoney(row.costUsd, currency())}
                              </span>
                            </td>
                          </tr>
                          <Show when={showDiag() && anomaly()}>
                            <tr class="ov-cache-drop-row ov-diag-row">
                              <td colspan={9} class="ov-diag-text">
                                ↳ {anomalyTooltip(anomaly()!)}
                              </td>
                            </tr>
                          </Show>
                          <Show when={showErr()}>
                            <tr class="ov-diag-row">
                              <td colspan={9}>
                                <div class="ov-err-box">
                                  <code class="ov-err-code">{row.error}</code>
                                  <button
                                    type="button"
                                    class="ov-action-btn ov-btn-xs"
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      void copyErrorText(row);
                                    }}
                                  >
                                    {copiedId() === row.id ? (
                                      <>
                                        <Check size={12} />
                                        <span>{commonText.copied}</span>
                                      </>
                                    ) : (
                                      <>
                                        <Copy size={12} />
                                        <span>{zh.span27}</span>
                                      </>
                                    )}
                                  </button>
                                </div>
                              </td>
                            </tr>
                          </Show>
                        </>
                      );
                    }}
                  </For>
                </tbody>
              </table>
              <Show when={filteredEvents().length === 0}>
                <div class="ov-empty-inline">
                  {eventFilter() === "error"
                    ? zh.ovEmptyInline2
                    : eventFilter() === "cache-drop"
                      ? zh.ovEmptyInline3
                      : zh.ovEmptyInline4}
                </div>
              </Show>
            </div>

            <div class="ov-row ov-muted">
              <span>
                {zh.span28}{Math.min(eventLimit(), filteredEvents().length)} / {filteredEvents().length}{" "}
                {zh.span29}
              </span>
              <Show when={filteredEvents().length > eventLimit()}>
                <button
                  type="button"
                  class="ov-action-btn"
                  onClick={() => setEventLimit((n) => n + 100)}
                >
                  {zh.ovActionBtn}
                </button>
              </Show>
            </div>
          </div>
        </Show>

        {/* Sub-tab 3: Models Breakdown & Official Pricing */}
        <Show when={subTab() === "models"}>
          <div class="ov-stack">
            <div class="ov-toolbar">
              <div class="ov-seg" role="tablist" aria-label={zh.ariaLabel10}>
                <button
                  type="button"
                  class="ov-seg-btn"
                  aria-pressed={modelsMode() === "both"}
                  onClick={() => setModelsMode("both")}
                >
                  {zh.ovSegBtn6}
                </button>
                <button
                  type="button"
                  class="ov-seg-btn"
                  aria-pressed={modelsMode() === "stats"}
                  onClick={() => setModelsMode("stats")}
                >
                  {zh.ovSegBtn7}
                </button>
                <button
                  type="button"
                  class="ov-seg-btn"
                  aria-pressed={modelsMode() === "pricing"}
                  onClick={() => setModelsMode("pricing")}
                >
                  {zh.ovSegBtn8}
                </button>
              </div>
            </div>

            <Show when={modelsMode() === "both" || modelsMode() === "stats"}>
              <section class="ov-card">
                <div class="ov-card-head">
                  <h2>{zh.h24}</h2>
                  <span class="ov-muted">{summary().models.length}{zh.ovMuted4}</span>
                </div>
                <div class="ov-table-wrap">
                  <table class="ov-table ov-models-table">
                    <thead>
                      <tr>
                        <th>{zh.span22}</th>
                        <th class="numeric">{zh.numeric7}</th>
                        <th class="numeric">{zh.numeric8}</th>
                        <th class="numeric">{zh.numeric4}</th>
                        <th class="numeric">{zh.numeric9}</th>
                        <th class="numeric">{zh.numeric10}</th>
                        <th class="numeric">{zh.span17}</th>
                      </tr>
                    </thead>
                    <tbody>
                      <For each={summary().models}>
                        {(m) => {
                          const denom = m.success + m.errors;
                          const okRate = denom > 0 ? `${Math.round((m.success / denom) * 100)}%` : "-";
                          return (
                            <tr>
                              <td>
                                <div class="ov-price-model">{m.id}</div>
                                <Show when={m.efforts.length > 0}>
                                  <div class="ov-efforts">
                                    <For each={m.efforts}>
                                      {(eff) => <span class="ov-effort">{eff}</span>}
                                    </For>
                                  </div>
                                </Show>
                              </td>
                              <td class="numeric">
                                <div>{m.requests.toLocaleString()}</div>
                                <div class="ov-muted">
                                  {okRate}
                                  {m.errors > 0 ? zh.ovMuted11(m.errors) : ""}
                                </div>
                              </td>
                              <td
                                class="numeric"
                                title={zh.title13(m.inputTokens.toLocaleString(), m.cacheReadTokens.toLocaleString(), m.outputTokens.toLocaleString())}
                              >
                                <div>{formatCompactNumber(m.tokens)}</div>
                                <div class="ov-muted">
                                  {zh.ovMuted12}{formatCompactNumber(m.inputTokens)}{zh.ovMuted13}{" "}
                                  {formatCompactNumber(m.outputTokens)}
                                </div>
                              </td>
                              <td class="numeric">
                                <span
                                  class="ov-cache-hit"
                                  data-tone={cacheTone(m.cacheHitPercent, false)}
                                >
                                  {m.cacheHitPercent == null
                                    ? "-"
                                    : `${m.cacheHitPercent.toFixed(1)}%`}
                                </span>
                              </td>
                              <td class="numeric">
                                {m.avgTtftMs == null ? "-" : `${(m.avgTtftMs / 1000).toFixed(2)}s`}
                              </td>
                              <td class="numeric">
                                <div>{m.avgTps == null ? "-" : `${m.avgTps.toFixed(1)} tok/s`}</div>
                                <div class="ov-muted">
                                  {m.peakTps == null ? "-" : zh.ovMuted14(m.peakTps.toFixed(1))}
                                </div>
                              </td>
                              <td class="numeric">
                                <span
                                  class="ov-cost-val"
                                  data-high={m.cost != null && m.cost >= 10 ? "true" : undefined}
                                >
                                  {formatMoney(m.cost, currency())}
                                </span>
                              </td>
                            </tr>
                          );
                        }}
                      </For>
                    </tbody>
                  </table>
                  <Show when={summary().models.length === 0}>
                    <div class="ov-empty-inline">{zh.ovEmptyInline5}</div>
                  </Show>
                </div>
              </section>
            </Show>

            <Show when={modelsMode() === "both" || modelsMode() === "pricing"}>
              <section class="ov-card">
                <div class="ov-card-head ov-pricing-head">
                  <div>
                    <h2>{zh.h25}</h2>
                    <span class="ov-muted">
                      {zh.ovMuted15}{currency()}{zh.ovMuted16}{effectivePricing().verifiedAt}
                      {effectivePricing().remoteLoaded ? " · 已同步远端价格表" : " · 内置价格表"}
                      {effectivePricing().customCount > 0 ? ` · ${effectivePricing().customCount} 项自定义` : ""}
                    </span>
                  </div>
                  <div class="ov-pricing-toolbar">
                    <button
                      type="button"
                      class="ov-action-btn"
                      disabled={sharedPricingSyncing()}
                      onClick={() => void syncPricingFromBackend(true)}
                      title="从官方托管的 pricing.json 立即同步最新模型单价与别名"
                    >
                      <RefreshCw size={12} classList={{ "ov-spin": sharedPricingSyncing() }} />
                      <span>{sharedPricingSyncing() ? "同步中…" : "同步远端单价"}</span>
                    </button>
                    <button
                      type="button"
                      class="ov-action-btn"
                      onClick={() => openPriceEditor()}
                    >
                      <Plus size={12} />
                      <span>自定义单价</span>
                    </button>
                  </div>
                </div>

                <Show when={sharedPricingResp()?.error}>
                  {(err) => (
                    <div class="ov-pricing-hint" title={err()}>
                      远端价格同步暂时失败，当前继续使用{sharedPricingResp()?.fromCache ? "本地缓存" : "内置"}价格表。
                    </div>
                  )}
                </Show>

                <Show when={unpricedModels().length > 0}>
                  <div class="ov-unpriced-banner">
                    <div class="ov-unpriced-title">
                      <AlertTriangle size={13} />
                      <span>检测到 {unpricedModels().length} 个未定价模型（暂未计入预估费用）：</span>
                    </div>
                    <div class="ov-unpriced-chips">
                      <For each={unpricedModels()}>
                        {(item) => (
                          <button
                            type="button"
                            class="ov-unpriced-chip"
                            onClick={() => openPriceEditor({ model: item.key })}
                            title={`共 ${item.requests} 次请求，${formatCompactNumber(item.tokens)} tokens — 点击为该模型设置单价`}
                          >
                            <span>{item.key}</span>
                            <small>{item.requests} 次 · 设置单价</small>
                          </button>
                        )}
                      </For>
                    </div>
                  </div>
                </Show>

                <Show when={priceEditorOpen()}>
                  <form class="ov-price-form" onSubmit={(e) => void handleSaveCustomPrice(e)}>
                    <div class="ov-price-form-grid">
                      <label class="ov-price-field">
                        <span>模型 ID</span>
                        <input
                          type="text"
                          placeholder="如 gemini-helium"
                          value={priceModelDraft()}
                          onInput={(e) => setPriceModelDraft(e.currentTarget.value)}
                          disabled={priceSaving()}
                        />
                      </label>
                      <label class="ov-price-field">
                        <span>输入 ($ / 1M)</span>
                        <input
                          type="number"
                          step="any"
                          min="0"
                          placeholder="1.5"
                          value={priceInputDraft()}
                          onInput={(e) => setPriceInputDraft(e.currentTarget.value)}
                          disabled={priceSaving()}
                        />
                      </label>
                      <label class="ov-price-field">
                        <span>缓存读 ($ / 1M)</span>
                        <input
                          type="number"
                          step="any"
                          min="0"
                          placeholder="0.075"
                          value={priceCacheDraft()}
                          onInput={(e) => setPriceCacheDraft(e.currentTarget.value)}
                          disabled={priceSaving()}
                        />
                      </label>
                      <label class="ov-price-field">
                        <span>输出 ($ / 1M)</span>
                        <input
                          type="number"
                          step="any"
                          min="0"
                          placeholder="7.5"
                          value={priceOutputDraft()}
                          onInput={(e) => setPriceOutputDraft(e.currentTarget.value)}
                          disabled={priceSaving()}
                        />
                      </label>
                    </div>
                    <Show when={priceError()}>
                      <div class="ov-price-error">{priceError()}</div>
                    </Show>
                    <div class="ov-price-form-actions">
                      <span class="ov-muted">单价统一按美元（$/1M tokens）保存，切换 CNY 时自动换算。</span>
                      <div class="ov-price-form-btns">
                        <button
                          type="button"
                          class="ov-action-btn"
                          disabled={priceSaving()}
                          onClick={() => setPriceEditorOpen(false)}
                        >
                          取消
                        </button>
                        <button
                          type="submit"
                          class="ov-primary-btn ov-compact-btn"
                          disabled={priceSaving()}
                        >
                          {priceSaving() ? "保存中…" : "保存单价"}
                        </button>
                      </div>
                    </div>
                  </form>
                </Show>

                <div class="ov-table-wrap">
                  <table class="ov-table ov-pricing-table">
                    <thead>
                      <tr>
                        <th>{zh.span22}</th>
                        <th class="numeric">{zh.numeric11}</th>
                        <th class="numeric">{zh.numeric12}</th>
                        <th class="numeric">{zh.numeric13}</th>
                        <th>{zh.th3}</th>
                        <th class="numeric">操作</th>
                      </tr>
                    </thead>
                    <tbody>
                      <For each={effectivePricing().rates}>
                        {(rate: EffectiveModelPriceRate) => {
                          const active = activeRateNumbers(rate, nowMs());
                          const note = rate.origin === "custom"
                            ? "本地自定义单价"
                            : rate.until && rate.next
                              ? zh.note(rate.until, fmtMoney(rate.next.input), fmtMoney(rate.next.cache), fmtMoney(rate.next.output))
                              : rate.cacheWrite != null
                                ? zh.note2(fmtMoney(rate.cacheWrite))
                                : zh.note3;
                          const originLabel =
                            rate.origin === "custom"
                              ? "自定义"
                              : rate.origin === "remote"
                                ? "远端"
                                : "内置";
                          return (
                            <tr>
                              <td class="ov-price-model">
                                <span>{rate.model}</span>
                                <span class="ov-price-origin" data-origin={rate.origin}>
                                  {originLabel}
                                </span>
                              </td>
                              <td class="numeric">{fmtMoney(active.input)}</td>
                              <td class="numeric">{fmtMoney(active.cache)}</td>
                              <td class="numeric">{fmtMoney(active.output)}</td>
                              <td class="ov-muted">{note}</td>
                              <td class="numeric ov-price-actions">
                                <button
                                  type="button"
                                  class="ov-icon-action"
                                  title="编辑此模型自定义单价"
                                  onClick={() =>
                                    openPriceEditor({
                                      model: rate.model,
                                      input: active.input,
                                      cache: active.cache,
                                      output: active.output,
                                    })
                                  }
                                >
                                  <Pencil size={12} />
                                </button>
                                <Show when={rate.origin === "custom"}>
                                  <button
                                    type="button"
                                    class="ov-icon-action is-danger"
                                    title={rate.hasFallbackDefault ? "恢复默认单价" : "删除自定义单价"}
                                    disabled={priceSaving()}
                                    onClick={() => void handleDeleteCustomPrice(rate.model)}
                                  >
                                    <Trash2 size={12} />
                                  </button>
                                </Show>
                              </td>
                            </tr>
                          );
                        }}
                      </For>
                    </tbody>
                  </table>
                </div>
              </section>
            </Show>
          </div>
        </Show>
      </div>
    </div>
  );
}
