import { invoke } from "@tauri-apps/api/core";
import {
  Activity,
  AlertTriangle,
  ArrowLeft,
  BarChart3,
  Check,
  Coins,
  Copy,
  Cpu,
  Database,
  Flame,
  Maximize2,
  Plug,
  RefreshCw,
  Search,
  Settings,
  ShieldAlert,
  Sparkles,
  Stethoscope,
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
import type { ErrorDiagnosis } from "./UsagePanel";
import {
  activeRateNumbers,
  annotateCacheAnomalies,
  anomalyBadgeLabel,
  anomalyTooltip,
  computeWeeklyPoolEstimates,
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
  PRICING_VERIFIED_AT,
  resolveDateRange,
  subscriptionIdentity,
  summarizeRequests,
  type CacheAnomaly,
  type DateRangePreset,
  type PricedUsageRequest,
  type UsageDashboardData,
  type WeeklyPoolEstimate,
} from "../lib/usageOverview";
import "./UsageOverview.css";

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
};

const COMPACT_PRESETS: readonly { label: string; tokens: number }[] = [
  { label: "关闭", tokens: 0 },
  { label: "80K", tokens: 80_000 },
  { label: "120K", tokens: 120_000 },
  { label: "160K", tokens: 160_000 },
];

const RANGE_OPTIONS: readonly { value: DateRangePreset; label: string }[] = [
  { value: "weeklyQuota", label: "本轮周限额" },
  { value: "today", label: "今天" },
  { value: "24h", label: "最近 24 小时" },
  { value: "yesterday", label: "昨天" },
  { value: "week", label: "本周" },
  { value: "month", label: "本月" },
  { value: "30d", label: "最近 30 天" },
  { value: "all", label: "全部时间" },
  { value: "custom", label: "自定义" },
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
        <h2>用量热力图</h2>
        <div class="ov-seg" role="tablist" aria-label="热力图指标">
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
            请求
          </button>
          <button
            type="button"
            class="ov-seg-btn"
            aria-pressed={metric() === "cost"}
            onClick={() => setMetric("cost")}
          >
            费用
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
    return denom > 0 ? `${Math.round((props.summary.success / denom) * 100)}% 成功` : "-";
  });

  return (
    <section class="ov-card">
      <div class="ov-card-head">
        <h2>模型健康时间线</h2>
        <span class="ov-muted">{overallPct()}</span>
      </div>
      <div class="ov-health">
        <Show
          when={entries().length > 0}
          fallback={<div class="ov-empty-inline">此时间范围内暂无请求</div>}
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
                        const tip = b.total ? `${b.good}/${b.total} 成功` : "无请求";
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
      const name = m.id === "__other__" ? "其他" : m.id;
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
        <svg viewBox="0 0 200 200" role="img" aria-label={props.metric === "cost" ? "各模型费用占比" : "各模型 Token 占比"}>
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
            {props.metric === "cost" ? `费用 (${props.currency})` : "Token"}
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
    if (isHostOnline()) {
      void loadQuota(host);
    }
  };

  const pricedRequests = createMemo(() => priceRequests(dashboard()?.requests ?? []));
  const pricedErrors = createMemo(() => priceRequests(dashboard()?.errors ?? []));

  const oldestTimestamp = createMemo(() => {
    const reqs = pricedRequests();
    let min: number | null = null;
    for (const r of reqs) {
      if (r.timestampMs != null && (min == null || r.timestampMs < min)) min = r.timestampMs;
    }
    return min;
  });

  const quotaPools = createMemo<QuotaPoolItem[]>(() => quota()?.quotaPools ?? []);

  const range = createMemo(() =>
    resolveDateRange(preset(), nowMs(), {
      customStart: customStart(),
      customEnd: customEnd(),
      oldestTimestamp: oldestTimestamp(),
      quotaPools: quotaPools(),
    }),
  );

  const summary = createMemo(() => summarizeRequests(pricedRequests(), range()));
  const anomalies = createMemo(() => annotateCacheAnomalies(summary().requests));
  const distEntries = createMemo(() => distributionModels(summary().models));
  const weeklyEstimates = createMemo<WeeklyPoolEstimate[]>(() =>
    computeWeeklyPoolEstimates(pricedRequests(), quotaPools(), nowMs()),
  );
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
        return `${formatShortDate(r.start)} 起 | ${formatResetCountdown(r.resetTimeMs, nowMs())}`;
      }
      if (r.status === "unstarted") {
        return "本轮周限额尚未开始消耗";
      }
      return `最近 7 天回退窗口（${formatShortDate(r.start)} 起）`;
    }
    return `${formatShortDate(r.start)} 至 ${formatShortDate(r.end)}`;
  });

  const weeklyCapSummary = createMemo(() => {
    const calibrated = weeklyEstimates().filter((e) => e.estimateUsd != null);
    if (!calibrated.length) return "";
    return calibrated
      .map(
        (e) =>
          `${e.label} 剩 ${formatMoney(e.remainingUsd, currency())} / 满 ${formatMoney(e.estimateUsd, currency())}`,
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
      subbarRef?.scrollIntoView({ behavior: "smooth", block: "nearest" });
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
    try {
      await navigator.clipboard.writeText(row.error || "");
      setCopiedId(row.id);
      window.setTimeout(() => {
        if (copiedId() === row.id) setCopiedId("");
      }, 1800);
    } catch {
      // Ignore clipboard failure
    }
  };

  const accountInitial = createMemo(() => {
    const q = quota();
    const raw = (q?.accountName || q?.email || currentHostObj()?.label || "A").trim();
    return raw.slice(0, 1).toUpperCase() || "A";
  });

  return (
    <div class="ov-page" classList={{ "is-embedded": Boolean(props.embedded) }}>
      <div class="ov-content">
        {/* Top Page Header */}
        <header class="ov-header">
          <div class="ov-header-left">
            <Show when={!props.embedded && props.onBack}>
              <button type="button" class="ov-back-btn" onClick={() => props.onBack?.()} title="返回工作台">
                <ArrowLeft size={15} />
                <span>返回</span>
              </button>
            </Show>
            <div class="ov-title-group">
              <h1>{props.embedded ? "用量概览" : "概览"}</h1>
              <span class="ov-meta-pill" title="只读扫描会话数据库">
                <Database size={12} />
                <span>
                  {dashboard()?.dataDir ?? "antigravity"} ({dashboard()?.scannedFiles ?? 0} 库)
                </span>
              </span>
            </div>
          </div>

          <div class="ov-header-right">
            <Show when={!props.embedded && props.hosts.length > 1}>
              <select
                class="ov-select"
                aria-label="切换主机"
                value={selectedHost()}
                onChange={(e) => {
                  setSelectedHost(e.currentTarget.value);
                  setEventLimit(100);
                  setEventModel("all");
                }}
              >
                <For each={props.hosts}>
                  {(h) => (
                    <option value={h.alias}>
                      {h.label} ({h.kind === "local" ? "本机" : h.kind === "wsl" ? "WSL" : "SSH"})
                    </option>
                  )}
                </For>
              </select>
            </Show>

            <div class="ov-seg" role="group" aria-label="计价货币">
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
                title="打开诊断与扩展中心"
                aria-label="打开诊断与扩展中心"
                onClick={() => props.onOpenDiagnostics?.()}
              >
                <Stethoscope size={14} />
              </button>
            </Show>

            <Show when={props.embedded && props.onToggleExpand}>
              <button
                type="button"
                class="ov-action-btn ov-icon-only"
                title="宽屏展开概览"
                aria-label="宽屏展开概览"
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
              title="重新扫描会话库并刷新实时额度"
            >
              <RefreshCw size={14} class={loadingDash() || loadingQuota() ? "ov-spin" : ""} />
              <Show when={!props.embedded}>
                <span>刷新</span>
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
                    aria-label="关闭异常提示"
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
                "统计文件暂时读取受限，当前展示上次缓存记录"}
            </span>
          </div>
        </Show>

        {/* Top Quota Hub Banner */}
        <section class="ov-card ov-quota-banner">
          <div class="ov-card-head ov-quota-head">
            <div class="ov-acct-head">
              <span class="ov-acct-avatar" data-plan={planInfo().style}>
                {accountInitial()}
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
                    (isHostOnline() ? "已连接语言服务器" : "离线只读模式（仅统计历史会话库）")}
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
                    <span>连接获取实时额度</span>
                  </button>
                }
              >
                <span class="ov-live-dot-pill">
                  <span class="ov-live-dot" />
                  <span>实时额度已同步</span>
                </span>
              </Show>
            </div>
          </div>

          <Show
            when={quotaPools().length > 0}
            fallback={
              <div class="ov-quota-empty">
                {isHostOnline()
                  ? loadingQuota()
                    ? "正在向语言服务器同步各模型池 5 小时与周限额..."
                    : "语言服务器未返回模型池配额明细，以下统计基于本地历史会话库。"
                  : "当前主机未连接，下方所有请求、Token、缓存命中与费用统计均直接只读解析自会话数据库。"}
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
                        <span class="ov-muted">{pool.modelLabels.length} 个模型</span>
                      </div>
                      <div class="ov-quota-pool-cols">
                        <div class="ov-quota-bucket">
                          <div class="ov-row">
                            <span class="ov-muted">5 小时限额</span>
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
                          <span class="ov-bucket-sub">{r5h() || "满额可用"}</span>
                        </div>
                        <div class="ov-quota-bucket">
                          <div class="ov-row">
                            <span class="ov-muted">周限额</span>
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
                          <span class="ov-bucket-sub">{rWk() || "暂无重置时间"}</span>
                        </div>
                      </div>
                      <div class="ov-quota-pool-est">
                        <span class="ov-est-label">
                          <Coins size={12} />
                          <span>周额度估算</span>
                        </span>
                        <span
                          class="ov-num"
                          title={
                            est()?.estimateUsd != null
                              ? `本轮已消耗 ${formatMoney(est()!.cycleCostUsd, currency())}（占比 ${((est()!.usedFraction ?? 0) * 100).toFixed(1)}%），推算满额约 ${formatMoney(est()!.estimateUsd, currency())}`
                              : "本周期消耗满 1% 后自动按官方单价推算美元额度"
                          }
                        >
                          {est()?.estimateUsd != null
                            ? `剩 ${formatMoney(est()!.remainingUsd, currency())} / 满 ${formatMoney(est()!.estimateUsd, currency())}`
                            : est() && est()!.cycleCostUsd > 0
                              ? `已用 ${formatMoney(est()!.cycleCostUsd, currency())}（满 1% 校准）`
                              : "消耗满 1% 后推算"}
                        </span>
                      </div>
                    </div>
                  );
                }}
              </For>
            </div>
          </Show>

          {/* Compact Cache Keepalive & Auto-Compact Quick Config Bar */}
          <Show when={props.onToggleCacheKeepalive || props.onChangeAutoCompactTokens}>
            <div class="ov-quick-config">
              <Show when={props.onToggleCacheKeepalive}>
                <label class="ov-quick-toggle" title="对话停顿期间按需发送轻量保活，减少 5 分钟缓存冷却后的重复上下文开销">
                  <Flame size={13} />
                  <span>保留缓存</span>
                  <input
                    type="checkbox"
                    checked={Boolean(props.cacheKeepaliveEnabled)}
                    onChange={(e) => props.onToggleCacheKeepalive?.(e.currentTarget.checked)}
                  />
                </label>
              </Show>
              <Show when={props.onChangeAutoCompactTokens}>
                <div class="ov-quick-compact">
                  <span class="ov-muted">自动压缩阈值</span>
                  <div class="ov-seg" role="group" aria-label="自动压缩阈值">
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
                  title="前往设置页调整更多缓存与告警参数"
                  onClick={() => props.onOpenSettings?.()}
                >
                  <Settings size={12} />
                  <span>更多配置</span>
                </button>
              </Show>
            </div>
          </Show>
        </section>

        {/* Time Range Toolbar */}
        <div class="ov-range-bar">
          <div class="ov-range-controls">
            <div class="ov-seg ov-seg-wrap" role="tablist" aria-label="统计时间范围">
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
                <span class="ov-muted">至</span>
                <input
                  type="date"
                  class="ov-date-input"
                  value={customEnd()}
                  onChange={(e) => setCustomEnd(e.currentTarget.value)}
                />
              </div>
            </Show>
          </div>
          <span class="ov-muted ov-range-note">{rangeSummaryLabel()}</span>
        </div>

        {/* 3 Sparkline KPI Cards */}
        <div class="ov-metrics">
          {/* Card 1: Requests */}
          <article class="ov-card ov-metric">
            <div class="ov-row ov-muted">
              <span>请求次数</span>
              <Activity size={16} />
            </div>
            <div class="ov-value">{summary().requests.length.toLocaleString()}</div>
            <div class="ov-metric-detail">
              <span>成功 {summary().success.toLocaleString()}</span>
              <button
                type="button"
                class="ov-drill-btn"
                data-tone={summary().errors > 0 ? "danger" : undefined}
                onClick={() => drillToSubTab("events", { eventStatus: "error" })}
                title="点击查看错误流水"
              >
                <span>错误 {summary().errors.toLocaleString()}</span>
                <Show when={summary().retries > 0}>
                  <span>(重试 {summary().retries})</span>
                </Show>
                <span>▾</span>
              </button>
            </div>
            <SparklineSvg values={summary().points.map((p) => p.requests)} tone="accent" />
          </article>

          {/* Card 2: Total Tokens & Cache Hit */}
          <article class="ov-card ov-metric">
            <div class="ov-row ov-muted">
              <span>累计 Token</span>
              <TrendingUp size={16} />
            </div>
            <div class="ov-value" title={summary().tokens.toLocaleString()}>
              {formatCompactNumber(summary().tokens)}
            </div>
            <div class="ov-metric-detail">
              <span>
                输入 {formatCompactNumber(summary().inputTokens)} / 输出{" "}
                {formatCompactNumber(summary().outputTokens)}
              </span>
              <span
                class="ov-cache-hit"
                data-tone={cacheTone(summary().cacheHitPercent, false)}
                title={`缓存读取 ${formatCompactNumber(summary().cacheReadTokens)}`}
              >
                缓存{" "}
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
                  title="点击定位掉缓存请求明细"
                >
                  {anomalies().size} 笔异常 ▾
                </button>
              </Show>
            </div>
            <SparklineSvg values={summary().points.map((p) => p.tokens)} tone="success" />
          </article>

          {/* Card 3: Estimated Cost */}
          <article class="ov-card ov-metric">
            <div class="ov-row ov-muted">
              <span>预估费用</span>
              <Coins size={16} />
            </div>
            <div class="ov-value">{formatMoney(summary().cost, currency())}</div>
            <div class="ov-metric-detail">
              <span>均次 {formatMoney(avgCostPerReq(), currency())}</span>
              <button
                type="button"
                class="ov-drill-btn"
                onClick={() => drillToSubTab("models", { modelMode: "pricing" })}
                title="查看官方百万 Token 单价参考表"
              >
                单价标准 ▾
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
          <div class="ov-seg" role="tablist" aria-label="概览视图切换">
            <button
              type="button"
              class="ov-seg-btn"
              aria-pressed={subTab() === "charts"}
              onClick={() => setSubTab("charts")}
            >
              <BarChart3 size={13} />
              <span>趋势与分布</span>
            </button>
            <button
              type="button"
              class="ov-seg-btn"
              aria-pressed={subTab() === "events"}
              onClick={() => setSubTab("events")}
            >
              <Activity size={13} />
              <span>请求与错误流水</span>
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
              <span>模型统计与单价</span>
            </button>
          </div>
          <span class="ov-muted">
            已按官方标准 API 单价折算（口径更新于 {PRICING_VERIFIED_AT}）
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
                <h2>用量分布</h2>
                <span class="ov-muted">按基础模型聚合（Top 5 与其他）</span>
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
                  fallback={<div class="ov-empty-inline">此时间范围内暂无请求</div>}
                >
                  <div class="ov-dist-legend">
                    <div class="ov-dist-legend-row ov-muted">
                      <span>模型</span>
                      <span>Token</span>
                      <span>费用</span>
                    </div>
                    <For each={distEntries()}>
                      {(item, idx) => (
                        <div class={`ov-dist-legend-row ov-chart-${Math.min(idx(), 5)}`}>
                          <span class="ov-dist-model">
                            <span class="ov-donut-dot" aria-hidden="true" />
                            <span
                              class="ov-label"
                              title={item.id === "__other__" ? "其他" : item.id}
                            >
                              {item.id === "__other__" ? "其他" : item.id}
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
              <div class="ov-seg" role="tablist" aria-label="事件状态筛选">
                <button
                  type="button"
                  class="ov-seg-btn"
                  aria-pressed={eventFilter() === "all"}
                  onClick={() => {
                    setEventFilter("all");
                    setEventLimit(100);
                  }}
                >
                  全部 ({scopedBaseRequests().length})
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
                  错误 ({scopedErrorUniverse().length})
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
                  缓存异常 ({anomalies().size})
                </button>
              </div>

              <div class="ov-search">
                <Search size={14} />
                <input
                  type="search"
                  placeholder="搜索模型、错误信息或会话 ID..."
                  value={eventQuery()}
                  onInput={(e) => setEventQuery(e.currentTarget.value)}
                />
              </div>

              <select
                class="ov-select"
                aria-label="筛选模型"
                value={eventModel()}
                onChange={(e) => setEventModel(e.currentTarget.value)}
              >
                <option value="all">全部模型</option>
                <For each={availableEventModels()}>
                  {(m) => <option value={m}>{m}</option>}
                </For>
              </select>

              <Show when={props.activeConversationId}>
                <select
                  class="ov-select"
                  aria-label="筛选会话范围"
                  value={eventScope()}
                  onChange={(e) => setEventScope(e.currentTarget.value as "all" | "current")}
                >
                  <option value="all">全部会话</option>
                  <option value="current">当前会话</option>
                </select>
              </Show>
            </div>

            <div class="ov-card ov-table-wrap">
              <table class="ov-table ov-requests-table">
                <thead>
                  <tr>
                    <th style={{ width: "126px" }}>时间</th>
                    <th style={{ width: "168px" }}>模型</th>
                    <th style={{ width: "68px" }}>结果</th>
                    <th class="numeric" style={{ width: "98px" }}>
                      速度 / 首字
                    </th>
                    <th class="numeric" style={{ width: "74px" }}>
                      新输入
                    </th>
                    <th class="numeric" style={{ width: "80px" }}>
                      缓存读取
                    </th>
                    <th class="numeric" style={{ width: "88px" }}>
                      缓存命中
                    </th>
                    <th class="numeric" style={{ width: "70px" }}>
                      输出
                    </th>
                    <th class="numeric" style={{ width: "72px" }}>
                      费用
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
                                  title="上下文压缩：生成摘要计入用量与费用，不计入解码速度"
                                >
                                  压缩
                                </span>
                              </Show>
                            </td>
                            <td>
                              <span class="ov-status" data-state={row.status}>
                                <span class="ov-status-dot" />
                                <span>
                                  {row.status === "success"
                                    ? "成功"
                                    : row.status === "error"
                                      ? "错误"
                                      : "已记录"}
                                </span>
                              </span>
                            </td>
                            <td
                              class="numeric"
                              title={
                                row.ttftMs != null && row.streamingMs != null
                                  ? `生成速度 ${row.tps ?? "-"} tok/s | 首字 ${(row.ttftMs / 1000).toFixed(2)}s | 流式 ${(row.streamingMs / 1000).toFixed(2)}s | 总耗时 ${((row.durationMs || 0) / 1000).toFixed(2)}s`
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
                                        <span>已复制</span>
                                      </>
                                    ) : (
                                      <>
                                        <Copy size={12} />
                                        <span>复制报错</span>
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
                    ? "暂无错误记录"
                    : eventFilter() === "cache-drop"
                      ? "当前范围未检测到缓存异常"
                      : "暂无请求记录"}
                </div>
              </Show>
            </div>

            <div class="ov-row ov-muted">
              <span>
                已显示 {Math.min(eventLimit(), filteredEvents().length)} / {filteredEvents().length}{" "}
                条
              </span>
              <Show when={filteredEvents().length > eventLimit()}>
                <button
                  type="button"
                  class="ov-action-btn"
                  onClick={() => setEventLimit((n) => n + 100)}
                >
                  显示更多 (+100)
                </button>
              </Show>
            </div>
          </div>
        </Show>

        {/* Sub-tab 3: Models Breakdown & Official Pricing */}
        <Show when={subTab() === "models"}>
          <div class="ov-stack">
            <div class="ov-toolbar">
              <div class="ov-seg" role="tablist" aria-label="模型统计视图">
                <button
                  type="button"
                  class="ov-seg-btn"
                  aria-pressed={modelsMode() === "both"}
                  onClick={() => setModelsMode("both")}
                >
                  同屏总览
                </button>
                <button
                  type="button"
                  class="ov-seg-btn"
                  aria-pressed={modelsMode() === "stats"}
                  onClick={() => setModelsMode("stats")}
                >
                  消耗与速度明细
                </button>
                <button
                  type="button"
                  class="ov-seg-btn"
                  aria-pressed={modelsMode() === "pricing"}
                  onClick={() => setModelsMode("pricing")}
                >
                  官方百万单价
                </button>
              </div>
            </div>

            <Show when={modelsMode() === "both" || modelsMode() === "stats"}>
              <section class="ov-card">
                <div class="ov-card-head">
                  <h2>各模型消耗与速度统计</h2>
                  <span class="ov-muted">{summary().models.length} 个模型</span>
                </div>
                <div class="ov-table-wrap">
                  <table class="ov-table ov-models-table">
                    <thead>
                      <tr>
                        <th>模型</th>
                        <th class="numeric">请求 / 成功</th>
                        <th class="numeric">总 Token</th>
                        <th class="numeric">缓存命中</th>
                        <th class="numeric">均首字</th>
                        <th class="numeric">均速 / 峰值</th>
                        <th class="numeric">预估费用</th>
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
                                  {m.errors > 0 ? ` (${m.errors}错)` : ""}
                                </div>
                              </td>
                              <td
                                class="numeric"
                                title={`新输入 ${m.inputTokens.toLocaleString()} / 缓存 ${m.cacheReadTokens.toLocaleString()} / 输出 ${m.outputTokens.toLocaleString()}`}
                              >
                                <div>{formatCompactNumber(m.tokens)}</div>
                                <div class="ov-muted">
                                  入 {formatCompactNumber(m.inputTokens)} / 出{" "}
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
                                  {m.peakTps == null ? "-" : `峰 ${m.peakTps.toFixed(1)}`}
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
                    <div class="ov-empty-inline">此时间范围内暂无模型统计</div>
                  </Show>
                </div>
              </section>
            </Show>

            <Show when={modelsMode() === "both" || modelsMode() === "pricing"}>
              <section class="ov-card">
                <div class="ov-card-head">
                  <h2>官方百万 Token 标准单价参考</h2>
                  <span class="ov-muted">
                    每 1M Token（{currency()}，输出含思考） 核对日期 {PRICING_VERIFIED_AT}
                  </span>
                </div>
                <div class="ov-table-wrap">
                  <table class="ov-table ov-pricing-table">
                    <thead>
                      <tr>
                        <th>模型</th>
                        <th class="numeric">输入 / 1M</th>
                        <th class="numeric">缓存读取 / 1M</th>
                        <th class="numeric">输出 / 1M</th>
                        <th>备注</th>
                      </tr>
                    </thead>
                    <tbody>
                      <For each={[...OFFICIAL_PRICING_RATES]}>
                        {(rate) => {
                          const active = activeRateNumbers(rate, nowMs());
                          const note = rate.until && rate.next
                            ? `${rate.until} 起调整为 ${formatMoney(rate.next.input, currency())} / ${formatMoney(rate.next.cache, currency())} / ${formatMoney(rate.next.output, currency())}`
                            : rate.cacheWrite != null
                              ? `5m 缓存写入 ${formatMoney(rate.cacheWrite, currency())}/1M`
                              : "标准 API 公开单价";
                          return (
                            <tr>
                              <td class="ov-price-model">{rate.model}</td>
                              <td class="numeric">{formatMoney(active.input, currency())}</td>
                              <td class="numeric">{formatMoney(active.cache, currency())}</td>
                              <td class="numeric">{formatMoney(active.output, currency())}</td>
                              <td class="ov-muted">{note}</td>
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
