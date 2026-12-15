import { invoke } from "@tauri-apps/api/core";
import {
  Activity,
  AlertCircle,
  AlertTriangle,
  BarChart3,
  Check,
  ChevronDown,
  ChevronRight,
  Clock,
  Copy,
  Flame,
  Gauge,
  Layers,
  Plug,
  RefreshCw,
  Settings,
  ShieldAlert,
  Sparkles,
  Stethoscope,
  User,
  X,
  Zap,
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
import type {
  ModelQuotaItem,
  QuotaBucketItem,
  QuotaPoolItem,
  UserQuotaSummary,
} from "../types";
import "./UsagePanel.css";

export type TokenGroup = {
  label: string;
  tokens: number;
};

export type SessionTelemetry = {
  ttftMs?: number | null;
  decodeTokPerSec?: number | null;
  contextTokens?: number | null;
  contextLimit?: number | null;
  tokenGroups?: TokenGroup[];
  cacheHitRate?: number | null;
  cacheExpiresAt?: number | null;
  speedHistory?: number[];
  turnCount?: number | null;
};

export type ErrorDiagnosis = {
  category: string;
  title: string;
  suggestion: string;
  raw?: string | null;
  occurredAt?: string | null;
};

export type UsagePanelProps = {
  visible: boolean;
  host: string;
  hostLabel?: string;
  online: boolean;
  onConnect: () => void;
  telemetry?: SessionTelemetry | null;
  lastErrorDiagnosis?: ErrorDiagnosis | null;
  lowQuotaAlertPercent?: number;
  cacheKeepaliveEnabled?: boolean;
  autoCompactTokens?: number;
  onToggleCacheKeepalive?: (enabled: boolean) => void;
  onChangeAutoCompactTokens?: (tokens: number) => void;
  onOpenSettings?: () => void;
  onOpenDiagnostics?: () => void;
  onOpenOverview?: (opts?: {
    subTab?: "charts" | "events" | "models";
    eventFilter?: "all" | "error" | "cache-drop";
    modelsMode?: "both" | "stats" | "pricing";
  }) => void;
  onDismissErrorDiagnosis?: () => void;
};

type QuotaTone = "ok" | "warn" | "danger";

const COMPACT_PRESETS: readonly { label: string; tokens: number }[] = [
  { label: "关闭", tokens: 0 },
  { label: "80K", tokens: 80_000 },
  { label: "120K", tokens: 120_000 },
  { label: "160K", tokens: 160_000 },
];

const CACHE_WINDOW_SECONDS = 300;
const EFFORT_SUFFIX_RE =
  /(?:\s*\((?:low|medium|high|xhigh|extra\s+high|max|minimal|thinking)\))+$/i;

function clampPct(fraction: number): number {
  if (!Number.isFinite(fraction)) return 0;
  return Math.max(0, Math.min(100, Math.round(fraction * 100)));
}

function quotaTone(fraction: number, lowThresholdPct = 15): QuotaTone {
  const pct = clampPct(fraction);
  if (pct <= Math.max(5, Math.floor(lowThresholdPct / 2))) return "danger";
  if (pct <= lowThresholdPct || fraction < 0.25) return "warn";
  return "ok";
}

function contextTone(pct: number): QuotaTone {
  if (pct >= 85) return "danger";
  if (pct >= 68) return "warn";
  return "ok";
}

function stripEffortSuffix(label: string): string {
  return label.trim().replace(EFFORT_SUFFIX_RE, "").trim();
}

function isBucketLiveReset(
  bucket?: QuotaBucketItem | null,
  nowMs = Date.now(),
): boolean {
  if (!bucket) return false;
  if (bucket.isReset) return true;
  if (!bucket.resetTime) return false;
  const resetMs = Date.parse(bucket.resetTime);
  if (!Number.isFinite(resetMs)) return false;
  const raw = bucket.remainingFraction;
  return nowMs >= resetMs && (raw == null || raw < 1);
}

function effectiveBucketFraction(
  bucket?: QuotaBucketItem | null,
  nowMs = Date.now(),
): number | null {
  if (!bucket) return null;
  if (isBucketLiveReset(bucket, nowMs)) return 1;
  if (
    typeof bucket.remainingFraction === "number" &&
    Number.isFinite(bucket.remainingFraction)
  ) {
    return Math.max(0, Math.min(1, bucket.remainingFraction));
  }
  return null;
}

function formatResetTime(
  raw?: string | null,
  nowMs = Date.now(),
  isReset = false,
): string {
  if (isReset) return "周期已重置";
  if (!raw) return "";
  const ms = Date.parse(raw);
  if (!Number.isFinite(ms)) return raw;
  const diffMs = ms - nowMs;
  if (diffMs <= 0) return "即将重置";
  const totalMins = Math.max(1, Math.ceil(diffMs / 60_000));
  const days = Math.floor(totalMins / 1440);
  const hours = Math.floor((totalMins % 1440) / 60);
  const mins = totalMins % 60;
  if (days > 0) {
    return hours > 0 ? `${days} 天 ${hours} 小时后重置` : `${days} 天后重置`;
  }
  if (hours > 0) {
    return mins > 0 ? `${hours} 小时 ${mins} 分钟后重置` : `${hours} 小时后重置`;
  }
  return `${mins} 分钟后重置`;
}

function formatBucketSubtext(
  bucket: QuotaBucketItem | null | undefined,
  nowMs: number,
  emptyFallback: string,
): string {
  if (!bucket) return emptyFallback;
  const reset = isBucketLiveReset(bucket, nowMs);
  const text = formatResetTime(bucket.resetTime, nowMs, reset);
  if (text) return text;
  const frac = effectiveBucketFraction(bucket, nowMs);
  if (frac != null && frac >= 1) return "满额可用";
  return "暂无重置时间";
}

function synthesizeFallbackPools(models: ModelQuotaItem[]): QuotaPoolItem[] {
  const buckets = new Map<
    string,
    { label: string; displayName: string; items: ModelQuotaItem[] }
  >();
  for (const m of models) {
    if (m.disabled || typeof m.remainingFraction !== "number") continue;
    const lower = m.label.toLowerCase();
    let key = "other";
    let label = "其他模型";
    let displayName = "其他模型";
    if (
      /claude|anthropic|opus|sonnet|haiku|fable|gpt|openai|\bo[134]\b|\b3p\b/i.test(
        lower,
      )
    ) {
      key = "claude";
      label = "Claude / GPT";
      displayName = "Claude / GPT Models";
    } else if (
      /gemini|orchestrator|carbon|argon|neon|hydrogen|helix|flash|nano[\s-]*banana/i.test(
        lower,
      )
    ) {
      key = "gemini";
      label = "Gemini";
      displayName = "Gemini Models";
    }
    const entry = buckets.get(key) ?? { label, displayName, items: [] };
    entry.items.push(m);
    buckets.set(key, entry);
  }

  const rank = (key: string) =>
    key === "gemini" ? 0 : key === "carbon" ? 1 : key === "argon" ? 2 : key === "claude" ? 3 : 4;

  const out: QuotaPoolItem[] = [];
  for (const [key, entry] of buckets.entries()) {
    let minItem = entry.items[0];
    let minFrac = entry.items[0].remainingFraction ?? 1;
    for (const item of entry.items) {
      const f = item.remainingFraction ?? 1;
      if (f < minFrac) {
        minFrac = f;
        minItem = item;
      }
    }
    const labels: string[] = [];
    for (const item of entry.items) {
      const base = stripEffortSuffix(item.label);
      if (base && !labels.some((x) => x.toLowerCase() === base.toLowerCase())) {
        labels.push(base);
      }
    }
    out.push({
      key,
      label: entry.label,
      displayName: entry.displayName,
      window5h: {
        bucketId: `${key}-5h-synthesized`,
        window: "5h",
        remainingFraction: Math.max(0, Math.min(1, minFrac)),
        resetTime: minItem.resetTime ?? null,
        isReset: false,
      },
      windowWeekly: null,
      modelLabels: labels,
    });
  }
  return out.sort((a, b) => rank(a.key) - rank(b.key));
}

function formatTokenCount(tokens?: number | null): string {
  if (tokens == null || !Number.isFinite(tokens) || tokens < 0) return "--";
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(2)}M`;
  if (tokens >= 10_000) return `${(tokens / 1_000).toFixed(1)}K`;
  if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(2)}K`;
  return `${Math.round(tokens)}`;
}

function formatTtft(ms?: number | null): string {
  if (ms == null || !Number.isFinite(ms) || ms < 0) return "--";
  if (ms >= 1000) return `${(ms / 1000).toFixed(2)} s`;
  return `${Math.round(ms)} ms`;
}

function formatSpeed(tokPerSec?: number | null): string {
  if (tokPerSec == null || !Number.isFinite(tokPerSec) || tokPerSec < 0) return "--";
  return `${tokPerSec.toFixed(1)} tok/s`;
}

function formatCountdown(seconds: number): string {
  const clamped = Math.max(0, Math.floor(seconds));
  const mins = Math.floor(clamped / 60);
  const secs = clamped % 60;
  return `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
}

function normalizeCacheHitPct(raw?: number | null): number | null {
  if (raw == null || !Number.isFinite(raw) || raw < 0) return null;
  const pct = raw <= 1 ? raw * 100 : raw;
  return Math.max(0, Math.min(100, Math.round(pct)));
}

function categoryBadgeLabel(category: string): string {
  const lower = category.trim().toLowerCase();
  switch (lower) {
    case "quota":
    case "rate_limit":
    case "429":
      return "配额受限";
    case "auth":
    case "unauthorized":
    case "401":
    case "403":
      return "认证异常";
    case "network":
    case "tls":
    case "eof":
      return "网络连接";
    case "context":
    case "context_limit":
      return "上下文超限";
    case "lock":
    case "sqlite":
      return "数据锁冲突";
    case "timeout":
      return "请求超时";
    default:
      return category.trim() || "运行诊断";
  }
}

function translateTokenGroupLabel(label: string): string {
  const lower = label.trim().toLowerCase();
  switch (lower) {
    case "system":
    case "system_prompt":
      return "系统提示";
    case "tools":
    case "tool_definitions":
      return "工具定义";
    case "rules":
      return "规则";
    case "skills":
      return "技能";
    case "history":
    case "messages":
    case "conversation":
      return "对话历史";
    case "context":
    case "files":
      return "文件上下文";
    case "memory":
      return "记忆";
    default:
      return label;
  }
}

function buildLocalQuotaErrorDiagnosis(rawError: string): ErrorDiagnosis {
  const lower = rawError.toLowerCase();
  if (lower.includes("429") || lower.includes("quota") || lower.includes("exhaust")) {
    return {
      category: "quota",
      title: "当前配额接口触发限流或配额已耗尽",
      suggestion: "请等待当前周期重置，或在模型选择器中切换至仍有剩余额度的模型池。",
      raw: rawError,
    };
  }
  if (
    lower.includes("401") ||
    lower.includes("403") ||
    lower.includes("unauth") ||
    lower.includes("token")
  ) {
    return {
      category: "auth",
      title: "账号认证凭证已过期或校验失败",
      suggestion: "请尝试断开并重新连接当前客户端以刷新语言服务器登录态。",
      raw: rawError,
    };
  }
  if (
    lower.includes("timeout") ||
    lower.includes("deadline") ||
    lower.includes("eof") ||
    lower.includes("tls")
  ) {
    return {
      category: "network",
      title: "读取语言服务器配额时连接中断或超时",
      suggestion: "请检查本机/远端网络连通性，或点击右上角刷新按钮重试；必要时可打开诊断中心查看日志。",
      raw: rawError,
    };
  }
  return {
    category: "配额读取失败",
    title: "无法从语言服务器获取最新额度信息",
    suggestion: "请点击右上角刷新重试；若持续报错，可复制诊断信息并前往诊断中心检查 LS 运行状态。",
    raw: rawError,
  };
}

function PoolQuotaRingSvg(props: {
  poolLabel: string;
  frac5h: number | null;
  fracWeekly: number | null;
  has5h: boolean;
  hasWeekly: boolean;
  lowThreshold: number;
}) {
  const size = 86;
  const cx = size / 2;
  const cy = size / 2;
  const isDual = () => props.has5h && props.hasWeekly;

  const outerR = 35;
  const innerR = 25;
  const outerCirc = 2 * Math.PI * outerR;
  const innerCirc = 2 * Math.PI * innerR;

  const primaryFrac = () => (props.has5h ? props.frac5h : props.fracWeekly);
  const primaryPct = () => (primaryFrac() != null ? clampPct(primaryFrac()!) : 0);
  const primaryHasVal = () => primaryFrac() != null;
  const primaryTone = () =>
    primaryHasVal() ? quotaTone(primaryFrac()!, props.lowThreshold) : "muted";
  const primaryCaption = () => (props.has5h ? "5h 余量" : "周余量");

  const weeklyHasVal = () => props.fracWeekly != null;
  const weeklyPct = () => (weeklyHasVal() ? clampPct(props.fracWeekly!) : 0);
  const weeklyTone = () =>
    weeklyHasVal() ? quotaTone(props.fracWeekly!, props.lowThreshold) : "muted";

  const outerOffset = () => outerCirc * (1 - (primaryHasVal() ? primaryPct() / 100 : 0));
  const innerOffset = () => innerCirc * (1 - (weeklyHasVal() ? weeklyPct() / 100 : 0));

  const ariaText = () => {
    if (isDual()) {
      return `${props.poolLabel} 5小时剩余 ${primaryHasVal() ? `${primaryPct()}%` : "未知"}，周限额剩余 ${weeklyHasVal() ? `${weeklyPct()}%` : "未知"}`;
    }
    return `${props.poolLabel} ${primaryCaption()} ${primaryHasVal() ? `${primaryPct()}%` : "未知"}`;
  };

  return (
    <div class="usage-pool-ring-wrap" aria-label={ariaText()}>
      <svg
        class="usage-pool-ring-svg"
        viewBox={`0 0 ${size} ${size}`}
        width={size}
        height={size}
      >
        <g transform={`rotate(-90 ${cx} ${cy})`}>
          <circle
            class="usage-ring-track"
            cx={cx}
            cy={cy}
            r={outerR}
            stroke-width={isDual() ? "6" : "7"}
            fill="none"
          />
          <circle
            class={`usage-ring-progress tone-${primaryTone()}`}
            cx={cx}
            cy={cy}
            r={outerR}
            stroke-width={isDual() ? "6" : "7"}
            stroke-linecap="round"
            fill="none"
            stroke-dasharray={`${outerCirc}`}
            stroke-dashoffset={`${outerOffset()}`}
          />
          <Show when={isDual()}>
            <circle
              class="usage-ring-track inner"
              cx={cx}
              cy={cy}
              r={innerR}
              stroke-width="5"
              fill="none"
            />
            <circle
              class={`usage-ring-progress inner tone-${weeklyTone()}`}
              cx={cx}
              cy={cy}
              r={innerR}
              stroke-width="5"
              stroke-linecap="round"
              fill="none"
              stroke-dasharray={`${innerCirc}`}
              stroke-dashoffset={`${innerOffset()}`}
            />
          </Show>
        </g>
      </svg>
      <div class="usage-pool-ring-center">
        <strong class={`tone-${primaryTone()}`}>
          {primaryHasVal() ? `${primaryPct()}%` : "--"}
        </strong>
        <span>{primaryCaption()}</span>
      </div>
    </div>
  );
}

function SpeedSparkline(props: { samples: number[] }) {
  const gradId = `agUsageSparkFill-${createUniqueId()}`;
  const width = 220;
  const height = 46;
  const padX = 4;
  const padY = 6;

  const geometry = createMemo(() => {
    const vals = props.samples.filter((v) => Number.isFinite(v) && v >= 0);
    if (vals.length === 0) return null;
    const min = Math.min(...vals);
    const max = Math.max(...vals);
    const span = Math.max(max - min, max * 0.25, 1);
    const baseMin = Math.max(0, min - span * 0.15);
    const baseMax = max + span * 0.12;
    const range = Math.max(baseMax - baseMin, 1);
    const usableW = width - padX * 2;
    const usableH = height - padY * 2;

    const points = vals.map((v, idx) => {
      const x =
        vals.length === 1
          ? padX + usableW / 2
          : padX + (idx / (vals.length - 1)) * usableW;
      const y = padY + usableH - ((v - baseMin) / range) * usableH;
      return { x: Number(x.toFixed(1)), y: Number(y.toFixed(1)), v };
    });

    const linePath =
      points.length === 1
        ? `M ${padX} ${points[0].y} L ${width - padX} ${points[0].y}`
        : points.map((p, i) => `${i === 0 ? "M" : "L"} ${p.x} ${p.y}`).join(" ");

    const areaPath =
      points.length === 1
        ? `M ${padX} ${height - padY} L ${padX} ${points[0].y} L ${width - padX} ${points[0].y} L ${width - padX} ${height - padY} Z`
        : `${linePath} L ${points[points.length - 1].x} ${height - padY} L ${points[0].x} ${height - padY} Z`;

    const last = points[points.length - 1];
    return { linePath, areaPath, last, min, max, count: vals.length };
  });

  return (
    <Show
      when={geometry()}
      fallback={
        <div class="usage-sparkline-empty">等待生成采样点后绘制速率曲线</div>
      }
    >
      {(geo) => (
        <div class="usage-sparkline-wrap">
          <div class="usage-sparkline-head">
            <span class="usage-sparkline-label">近期解码速度趋势</span>
            <span class="usage-sparkline-stats">
              峰值 {geo().max.toFixed(1)} tok/s ({geo().count} 轮)
            </span>
          </div>
          <svg
            class="usage-sparkline-svg"
            viewBox={`0 0 ${width} ${height}`}
            preserveAspectRatio="none"
            role="img"
            aria-label="近期推理速度折线图"
          >
            <defs>
              <linearGradient id={gradId} x1="0" y1="0" x2="0" y2="1">
                <stop offset="0%" stop-color="var(--accent)" stop-opacity="0.28" />
                <stop offset="100%" stop-color="var(--accent)" stop-opacity="0.01" />
              </linearGradient>
            </defs>
            <path class="usage-sparkline-area" d={geo().areaPath} fill={`url(#${gradId})`} />
            <path class="usage-sparkline-line" d={geo().linePath} fill="none" />
            <circle class="usage-sparkline-dot-glow" cx={geo().last.x} cy={geo().last.y} r="4.5" />
            <circle class="usage-sparkline-dot" cx={geo().last.x} cy={geo().last.y} r="2.5" />
          </svg>
        </div>
      )}
    </Show>
  );
}

export function UsagePanel(props: UsagePanelProps) {
  const [quota, setQuota] = createSignal<UserQuotaSummary | null>(null);
  const [loading, setLoading] = createSignal(false);
  const [error, setError] = createSignal("");
  const [nowMs, setNowMs] = createSignal(Date.now());
  const [capturedSpeeds, setCapturedSpeeds] = createSignal<number[]>([]);
  const [copiedDiag, setCopiedDiag] = createSignal(false);
  const [rawDiagExpanded, setRawDiagExpanded] = createSignal(false);
  const [rawModelsExpanded, setRawModelsExpanded] = createSignal(false);

  let loadedHost = "";
  let requestSeq = 0;

  const lowThreshold = () => {
    const raw = props.lowQuotaAlertPercent ?? 15;
    return Math.max(1, Math.min(95, Math.round(raw)));
  };

  async function load(force = false) {
    const host = props.host;
    if (!host || !props.online) return;
    if (!force && loadedHost === host && quota()) return;
    const seq = ++requestSeq;
    setLoading(true);
    setError("");
    try {
      const data = await invoke<UserQuotaSummary>("get_user_quota", { host });
      if (seq !== requestSeq) return;
      loadedHost = host;
      setQuota(data);
      setNowMs(Date.now());
    } catch (err) {
      if (seq !== requestSeq) return;
      setError(String(err));
    } finally {
      if (seq === requestSeq) setLoading(false);
    }
  }

  createEffect(() => {
    const host = props.host;
    const visible = props.visible;
    const online = props.online;
    if (!online) {
      loadedHost = "";
      setQuota(null);
      setError("");
      setLoading(false);
      return;
    }
    if (visible && host && loadedHost !== host) {
      void load(true);
    }
  });

  // Live tick: 1s while cache countdown is active, 30s otherwise while visible to refresh reset timers
  createEffect(() => {
    if (!props.visible) return;
    const expiresAt = props.telemetry?.cacheExpiresAt;
    const hasLiveCache = Boolean(expiresAt && expiresAt > Date.now());
    setNowMs(Date.now());
    const intervalMs = hasLiveCache ? 1000 : 30_000;
    const timer = window.setInterval(() => {
      setNowMs(Date.now());
    }, intervalMs);
    onCleanup(() => window.clearInterval(timer));
  });

  // Automatically record decode speed samples if caller streams live decodeTokPerSec without speedHistory
  createEffect(() => {
    const speed = props.telemetry?.decodeTokPerSec;
    if (typeof speed !== "number" || !Number.isFinite(speed) || speed <= 0) return;
    setCapturedSpeeds((prev) => {
      if (prev.length > 0 && Math.abs(prev[prev.length - 1] - speed) < 0.05) return prev;
      return [...prev.slice(-15), speed];
    });
  });

  const activeModels = createMemo(() => (quota()?.models ?? []).filter((m) => !m.disabled));
  const modelsWithQuota = createMemo(() =>
    activeModels().filter((m) => typeof m.remainingFraction === "number"),
  );

  const quotaPools = createMemo<QuotaPoolItem[]>(() => {
    const data = quota();
    if (!data) return [];
    if (Array.isArray(data.quotaPools) && data.quotaPools.length > 0) {
      return data.quotaPools;
    }
    return synthesizeFallbackPools(data.models ?? []);
  });

  const lowQuotaSummary = createMemo(() => {
    const now = nowMs();
    const threshold = lowThreshold();
    const pools = quotaPools();
    const lowPoolLabels: string[] = [];
    let lowestPct: number | null = null;

    if (pools.length > 0) {
      for (const pool of pools) {
        const candidates = [
          effectiveBucketFraction(pool.window5h, now),
          effectiveBucketFraction(pool.windowWeekly, now),
        ].filter((v): v is number => v !== null);
        if (candidates.length === 0) continue;
        const poolMinPct = Math.min(...candidates.map(clampPct));
        if (lowestPct === null || poolMinPct < lowestPct) {
          lowestPct = poolMinPct;
        }
        if (poolMinPct <= threshold) {
          lowPoolLabels.push(pool.label);
        }
      }
      return { lowPoolLabels, lowestPct };
    }

    const list = modelsWithQuota();
    if (list.length > 0) {
      lowestPct = Math.min(...list.map((m) => clampPct(m.remainingFraction ?? 1)));
      if (lowestPct <= threshold) {
        lowPoolLabels.push("当前模型池");
      }
    }
    return { lowPoolLabels, lowestPct };
  });

  const hasLowQuotaWarning = createMemo(() => {
    const lowest = lowQuotaSummary().lowestPct;
    return lowest !== null && lowest <= lowThreshold();
  });

  // Context window calculations
  const contextUsage = createMemo(() => {
    const tel = props.telemetry;
    if (!tel) return null;
    const used = tel.contextTokens ?? null;
    const limit = tel.contextLimit ?? null;
    const hasUsed = typeof used === "number" && Number.isFinite(used) && used >= 0;
    const hasLimit = typeof limit === "number" && Number.isFinite(limit) && limit > 0;
    const pct = hasUsed && hasLimit ? Math.min(100, Math.round((used / limit) * 100)) : 0;

    const rawGroups = (tel.tokenGroups ?? []).filter(
      (g) => typeof g.tokens === "number" && Number.isFinite(g.tokens) && g.tokens > 0,
    );
    const groupSum = rawGroups.reduce((acc, g) => acc + g.tokens, 0);
    const segments: { label: string; tokens: number; pctOfLimit: number; colorIndex: number }[] = [];
    const denom = hasLimit ? limit : Math.max(hasUsed ? used : 0, groupSum, 1);

    rawGroups.forEach((g, idx) => {
      segments.push({
        label: translateTokenGroupLabel(g.label),
        tokens: g.tokens,
        pctOfLimit: Math.max(0, Math.min(100, (g.tokens / denom) * 100)),
        colorIndex: idx % 5,
      });
    });

    if (hasUsed && used > groupSum + 64) {
      const remainder = used - groupSum;
      segments.push({
        label: rawGroups.length > 0 ? "对话与其他" : "当前上下文",
        tokens: remainder,
        pctOfLimit: Math.max(0, Math.min(100, (remainder / denom) * 100)),
        colorIndex: 4,
      });
    }

    return {
      used,
      limit,
      hasUsed,
      hasLimit,
      pct,
      tone: contextTone(pct),
      segments,
    };
  });

  const sparklineSamples = createMemo(() => {
    const explicit = props.telemetry?.speedHistory;
    if (explicit && explicit.length > 0) return explicit.slice(-16);
    return capturedSpeeds();
  });

  // Cache heat state
  const cacheState = createMemo(() => {
    const tel = props.telemetry;
    const hitPct = normalizeCacheHitPct(tel?.cacheHitRate);
    const expiresAt = tel?.cacheExpiresAt ?? null;
    const remSec =
      expiresAt != null && Number.isFinite(expiresAt)
        ? Math.max(0, Math.floor((expiresAt - nowMs()) / 1000))
        : 0;
    const heatPct = Math.max(0, Math.min(100, Math.round((remSec / CACHE_WINDOW_SECONDS) * 100)));

    let status: "hot" | "cooling" | "cold" = "cold";
    let statusLabel = "已冷却";
    if (remSec > 120) {
      status = "hot";
      statusLabel = "缓存炽热";
    } else if (remSec > 0) {
      status = "cooling";
      statusLabel = "即将过期";
    }

    return { hitPct, remSec, heatPct, status, statusLabel };
  });

  // Error diagnosis card source: explicit prop takes priority, else local fetch error
  const activeDiagnosis = createMemo<ErrorDiagnosis | null>(() => {
    if (props.lastErrorDiagnosis) return props.lastErrorDiagnosis;
    if (error()) return buildLocalQuotaErrorDiagnosis(error());
    return null;
  });

  async function copyDiagnosis(diag: ErrorDiagnosis) {
    const lines = [
      "=== Antigravity Desktop 诊断摘要 ===",
      `时间：${diag.occurredAt || new Date().toISOString()}`,
      `目标主机：${props.hostLabel || props.host || "未选择"}`,
      `错误分类：${categoryBadgeLabel(diag.category)}`,
      `中文说明：${diag.title}`,
      `排查建议：${diag.suggestion}`,
    ];
    if (diag.raw) {
      lines.push(`原始报错：${diag.raw}`);
    }
    try {
      await navigator.clipboard?.writeText(lines.join("\n"));
      setCopiedDiag(true);
      window.setTimeout(() => setCopiedDiag(false), 1800);
    } catch {
      // Ignore clipboard permission failure
    }
  }

  return (
    <div class="usage-panel">
      <div class="usage-header">
        <div class="usage-header-title">
          <Sparkles size={14} />
          <strong>额度与遥测</strong>
          <Show when={props.hostLabel}>
            <span class="usage-host-chip">{props.hostLabel}</span>
          </Show>
          <Show when={hasLowQuotaWarning()}>
            <span
              class={`usage-low-badge ${lowQuotaSummary().lowestPct !== null && lowQuotaSummary().lowestPct! <= 5 ? "danger" : "warn"}`}
              title={`配额池 ${lowQuotaSummary().lowPoolLabels.join("、")} 剩余配额不高于 ${lowThreshold()}%`}
            >
              <AlertTriangle size={11} />
              低配额预警
            </span>
          </Show>
        </div>
        <div class="usage-header-actions">
          <Show when={props.onOpenOverview}>
            <button
              type="button"
              class="usage-chip-btn"
              title="打开完整用量概览（热力图、请求流水与单价统计）"
              onClick={() => props.onOpenOverview?.({ subTab: "charts" })}
            >
              <BarChart3 size={12} />
              <span>完整概览</span>
            </button>
          </Show>
          <Show when={props.onOpenDiagnostics}>
            <button
              type="button"
              class="icon"
              title="打开诊断与扩展中心"
              aria-label="打开诊断与扩展中心"
              onClick={() => props.onOpenDiagnostics?.()}
            >
              <Stethoscope size={13} />
            </button>
          </Show>
          <Show when={props.online}>
            <button
              type="button"
              class="icon"
              title="刷新配额信息"
              aria-label="刷新配额信息"
              disabled={loading()}
              onClick={() => void load(true)}
            >
              <RefreshCw size={13} classList={{ spin: loading() }} />
            </button>
          </Show>
        </div>
      </div>

      <div class="usage-body">
        {/* Chinese Error Diagnosis Card (shown even when offline if an error occurred) */}
        <Show when={activeDiagnosis()}>
          {(diag) => (
            <section class="usage-card usage-diag-card" role="alert">
              <div class="usage-diag-head">
                <div class="usage-diag-title-group">
                  <ShieldAlert size={15} />
                  <span class="usage-diag-category">{categoryBadgeLabel(diag().category)}</span>
                  <h3>异常诊断</h3>
                </div>
                <div class="usage-diag-actions">
                  <button
                    type="button"
                    class="usage-chip-btn"
                    onClick={() => void copyDiagnosis(diag())}
                  >
                    <Show when={copiedDiag()} fallback={<><Copy size={11} /> 复制诊断</>}>
                      <Check size={11} /> 已复制
                    </Show>
                  </button>
                  <Show when={props.lastErrorDiagnosis && props.onDismissErrorDiagnosis}>
                    <button
                      type="button"
                      class="icon"
                      title="忽略该提示"
                      aria-label="忽略该提示"
                      onClick={() => props.onDismissErrorDiagnosis?.()}
                    >
                      <X size={12} />
                    </button>
                  </Show>
                </div>
              </div>
              <p class="usage-diag-summary">{diag().title}</p>
              <div class="usage-diag-suggestion">
                <strong>建议处理：</strong>
                <span>{diag().suggestion}</span>
              </div>
              <Show when={diag().raw}>
                <div class="usage-diag-raw-wrap">
                  <button
                    type="button"
                    class="usage-diag-raw-toggle"
                    aria-expanded={rawDiagExpanded()}
                    onClick={() => setRawDiagExpanded(!rawDiagExpanded())}
                  >
                    <Show when={rawDiagExpanded()} fallback={<ChevronRight size={12} />}>
                      <ChevronDown size={12} />
                    </Show>
                    <span>查看原始错误信息</span>
                  </button>
                  <Show when={rawDiagExpanded()}>
                    <pre class="usage-diag-raw">{diag().raw}</pre>
                  </Show>
                </div>
              </Show>
            </section>
          )}
        </Show>

        <Show
          when={props.online}
          fallback={
            <div class="usage-empty">
              <div class="emblem">
                <Sparkles size={24} />
              </div>
              <h2>客户端未连接</h2>
              <p>连接到目标语言服务器后，即可实时查看各模型配额池、上下文 Token 构成与缓存热度。</p>
              <Show when={props.host}>
                <div style={{ display: "flex", gap: "8px", "flex-wrap": "wrap", "justify-content": "center" }}>
                  <button type="button" class="primary compact" onClick={props.onConnect}>
                    <Plug size={13} />
                    立即连接
                  </button>
                  <Show when={props.onOpenOverview}>
                    <button
                      type="button"
                      class="usage-chip-btn"
                      onClick={() => props.onOpenOverview?.({ subTab: "charts" })}
                    >
                      <BarChart3 size={13} />
                      <span>查看历史概览</span>
                    </button>
                  </Show>
                </div>
              </Show>
            </div>
          }
        >
          <>
            <Show when={error() && !activeDiagnosis()}>
              <div class="usage-error" role="alert">
                <AlertCircle size={14} />
                <span>{error()}</span>
              </div>
            </Show>

            <Show
              when={quota()}
              fallback={
                <div class="usage-card usage-loading">
                  <Show when={loading()} fallback={<span>点击右上角刷新获取最新配额。</span>}>
                    <span class="spinner" />
                    <span>正在读取实时额度与模型配额池…</span>
                  </Show>
                </div>
              }
            >
              {(data) => (
                <>
                  {/* Account Summary Header Card */}
                  <section class="usage-card usage-account-card">
                    <div class="usage-account-head">
                      <div class="usage-avatar">
                        <User size={16} />
                      </div>
                      <div class="usage-account-info">
                        <strong>{data().accountName || data().email || "已登录账号"}</strong>
                        <Show when={data().email && data().accountName}>
                          <span>{data().email}</span>
                        </Show>
                      </div>
                      <div class="usage-plan-pills">
                        <Show when={data().planName}>
                          <span class="usage-pill accent">{data().planName}</span>
                        </Show>
                        <Show when={data().tierName && data().tierName !== data().planName}>
                          <span class="usage-pill">{data().tierName}</span>
                        </Show>
                      </div>
                    </div>

                    <Show when={hasLowQuotaWarning()}>
                      <div class="usage-low-banner">
                        <AlertTriangle size={13} />
                        <span>
                          {lowQuotaSummary().lowPoolLabels.join("、")} 配额池余量不高于 {lowThreshold()}%，建议留意周期重置时间或切换其他模型池。
                        </span>
                      </div>
                    </Show>
                  </section>

                  {/* Consolidated Quota Pool Cards */}
                  <Show
                    when={quotaPools().length > 0}
                    fallback={
                      <section class="usage-card">
                        <div class="usage-section-head">
                          <h3>模型配额池</h3>
                          <span class="usage-count">{activeModels().length} 个模型</span>
                        </div>
                        <p class="usage-muted">
                          当前语言服务器暂未下发配额池余量数据，可点击右上角刷新重试。
                        </p>
                      </section>
                    }
                  >
                    <div class="usage-pool-list">
                      <For each={quotaPools()}>
                        {(pool) => {
                          const has5h = () => pool.window5h != null;
                          const hasWeekly = () => pool.windowWeekly != null;
                          const frac5h = () => effectiveBucketFraction(pool.window5h, nowMs());
                          const fracWeekly = () =>
                            effectiveBucketFraction(pool.windowWeekly, nowMs());
                          const pct5h = () => (frac5h() != null ? clampPct(frac5h()!) : null);
                          const pctWeekly = () =>
                            fracWeekly() != null ? clampPct(fracWeekly()!) : null;
                          const tone5h = () =>
                            frac5h() != null ? quotaTone(frac5h()!, lowThreshold()) : "muted";
                          const toneWeekly = () =>
                            fracWeekly() != null
                              ? quotaTone(fracWeekly()!, lowThreshold())
                              : "muted";
                          const poolIsLow = () => {
                            const vals = [pct5h(), pctWeekly()].filter(
                              (v): v is number => v !== null,
                            );
                            return vals.some((v) => v <= lowThreshold());
                          };
                          const poolWorstTone = (): QuotaTone => {
                            if (tone5h() === "danger" || toneWeekly() === "danger") return "danger";
                            if (tone5h() === "warn" || toneWeekly() === "warn") return "warn";
                            return "ok";
                          };
                          const sub5h = () =>
                            formatBucketSubtext(pool.window5h, nowMs(), "官方未下发 5 小时窗口");
                          const subWeekly = () =>
                            formatBucketSubtext(pool.windowWeekly, nowMs(), "周限额：官方未下发");

                          return (
                            <section
                              class={`usage-card usage-pool-card pool-key-${pool.key}`}
                              classList={{ "is-low": poolIsLow() }}
                            >
                              <div class="usage-pool-head">
                                <div class="usage-pool-title-group">
                                  <span class={`usage-pool-emblem pool-key-${pool.key}`} />
                                  <h3>{pool.label}</h3>
                                  <Show when={pool.modelLabels.length > 0}>
                                    <span class="usage-count">
                                      {pool.modelLabels.length} 款模型
                                    </span>
                                  </Show>
                                </div>
                                <Show
                                  when={poolIsLow()}
                                  fallback={
                                    <span class="usage-pool-mode-pill">
                                      {has5h() && hasWeekly() ? "双周期" : "5 小时周期"}
                                    </span>
                                  }
                                >
                                  <span class={`usage-pool-status tone-${poolWorstTone()}`}>
                                    {poolWorstTone() === "danger" ? "即将耗尽" : "余量偏低"}
                                  </span>
                                </Show>
                              </div>

                              <div class="usage-pool-body">
                                <PoolQuotaRingSvg
                                  poolLabel={pool.label}
                                  frac5h={frac5h()}
                                  fracWeekly={fracWeekly()}
                                  has5h={has5h()}
                                  hasWeekly={hasWeekly()}
                                  lowThreshold={lowThreshold()}
                                />

                                <div class="usage-pool-windows">
                                  <div class="usage-ring-row">
                                    <span class={`usage-ring-dot outer tone-${tone5h()}`} />
                                    <div class="usage-ring-row-info">
                                      <div class="usage-ring-row-top">
                                        <strong>5 小时周期</strong>
                                        <span class={`usage-pct tone-${tone5h()}`}>
                                          {pct5h() !== null ? `${pct5h()}%` : "--"}
                                        </span>
                                      </div>
                                      <span class="usage-ring-row-sub">{sub5h()}</span>
                                    </div>
                                  </div>

                                  <div class="usage-ring-row">
                                    <span
                                      class={`usage-ring-dot inner tone-${hasWeekly() ? toneWeekly() : "muted"}`}
                                    />
                                    <div class="usage-ring-row-info">
                                      <div class="usage-ring-row-top">
                                        <strong>周限额周期</strong>
                                        <span
                                          class={`usage-pct tone-${hasWeekly() ? toneWeekly() : "muted"}`}
                                        >
                                          {hasWeekly() && pctWeekly() !== null
                                            ? `${pctWeekly()}%`
                                            : "--"}
                                        </span>
                                      </div>
                                      <span
                                        class="usage-ring-row-sub"
                                        classList={{ "is-unavailable": !hasWeekly() }}
                                      >
                                        {subWeekly()}
                                      </span>
                                    </div>
                                  </div>
                                </div>
                              </div>

                              <Show when={pool.modelLabels.length > 0}>
                                <div class="usage-pool-models" aria-label={`${pool.label} 包含的模型`}>
                                  <For each={pool.modelLabels}>
                                    {(modelName) => (
                                      <span class="usage-model-pill" title={modelName}>
                                        {modelName}
                                      </span>
                                    )}
                                  </For>
                                </div>
                              </Show>
                            </section>
                          );
                        }}
                      </For>
                    </div>
                  </Show>

                  {/* Context Window Breakdown & Speed Sparkline Card */}
                  <section class="usage-card usage-telemetry-card">
                    <div class="usage-section-head">
                      <div class="usage-section-title">
                        <Layers size={14} />
                        <h3>上下文窗口与推理速率</h3>
                      </div>
                      <Show when={contextUsage()?.hasLimit}>
                        <span class={`usage-pct tone-${contextUsage()!.tone}`}>
                          {contextUsage()!.pct}%
                        </span>
                      </Show>
                    </div>

                    <Show
                      when={props.telemetry}
                      fallback={
                        <p class="usage-muted">
                          当前会话暂无实时上下文遥测，发送对话后将自动展示上下文 Token 占比、首字延迟与解码速度曲线。
                        </p>
                      }
                    >
                      {(tel) => (
                        <>
                          <div class="usage-ctx-summary">
                            <span class="usage-ctx-label">已用上下文</span>
                            <strong class="usage-ctx-numbers">
                              {formatTokenCount(tel().contextTokens)}
                              <Show when={tel().contextLimit}>
                                {` / ${formatTokenCount(tel().contextLimit)}`}
                              </Show>
                            </strong>
                          </div>

                          <div
                            class="usage-segmented-track"
                            role="progressbar"
                            aria-valuenow={contextUsage()?.pct ?? 0}
                            aria-valuemin={0}
                            aria-valuemax={100}
                            aria-label="上下文 Token 占用分布"
                          >
                            <Show
                              when={(contextUsage()?.segments.length ?? 0) > 0}
                              fallback={
                                <div
                                  class={`usage-bar-fill tone-${contextUsage()?.tone ?? "ok"}`}
                                  style={{ width: `${contextUsage()?.pct ?? 0}%` }}
                                />
                              }
                            >
                              <For each={contextUsage()!.segments}>
                                {(seg) => (
                                  <div
                                    class={`usage-seg seg-color-${seg.colorIndex}`}
                                    style={{ width: `${Math.max(1.5, seg.pctOfLimit)}%` }}
                                    title={`${seg.label}: ${formatTokenCount(seg.tokens)} tokens`}
                                  />
                                )}
                              </For>
                            </Show>
                          </div>

                          <Show when={(contextUsage()?.segments.length ?? 0) > 0}>
                            <div class="usage-seg-legend">
                              <For each={contextUsage()!.segments}>
                                {(seg) => (
                                  <span class="usage-seg-chip">
                                    <span class={`usage-seg-swatch seg-color-${seg.colorIndex}`} />
                                    <span>{seg.label}</span>
                                    <strong>{formatTokenCount(seg.tokens)}</strong>
                                  </span>
                                )}
                              </For>
                            </div>
                          </Show>

                          <div class="usage-perf-grid">
                            <div class="usage-perf-stat">
                              <span class="usage-perf-label">
                                <Zap size={11} />
                                首字延迟 (TTFT)
                              </span>
                              <strong>{formatTtft(tel().ttftMs)}</strong>
                            </div>
                            <div class="usage-perf-stat">
                              <span class="usage-perf-label">
                                <Gauge size={11} />
                                解码速率
                              </span>
                              <strong>{formatSpeed(tel().decodeTokPerSec)}</strong>
                            </div>
                          </div>

                          <SpeedSparkline samples={sparklineSamples()} />
                        </>
                      )}
                    </Show>
                  </section>

                  {/* Cache Heat & Optimization Card */}
                  <section class="usage-card usage-cache-card">
                    <div class="usage-section-head">
                      <div class="usage-section-title">
                        <Flame size={14} />
                        <h3>缓存热度与自动优化</h3>
                      </div>
                      <span class={`usage-heat-badge heat-${cacheState().status}`}>
                        <span class="usage-heat-dot" />
                        {cacheState().statusLabel}
                      </span>
                    </div>

                    <div class="usage-cache-metrics">
                      <div class="usage-cache-metric-box">
                        <span class="usage-cache-label">
                          <Activity size={11} />
                          近期缓存命中率
                        </span>
                        <strong>
                          {cacheState().hitPct !== null ? `${cacheState().hitPct}%` : "--"}
                        </strong>
                        <div class="usage-bar-track">
                          <div
                            class="usage-bar-fill tone-ok"
                            style={{ width: `${cacheState().hitPct ?? 0}%` }}
                          />
                        </div>
                      </div>

                      <div class="usage-cache-metric-box">
                        <span class="usage-cache-label">
                          <Clock size={11} />
                          5 分钟热度余量
                        </span>
                        <strong>
                          {cacheState().remSec > 0 ? formatCountdown(cacheState().remSec) : "待预热"}
                        </strong>
                        <div class="usage-bar-track">
                          <div
                            class={`usage-bar-fill heat-fill-${cacheState().status}`}
                            style={{ width: `${cacheState().heatPct}%` }}
                          />
                        </div>
                      </div>
                    </div>

                    <div class="usage-opt-controls">
                      <div class="usage-opt-row">
                        <div class="usage-opt-info">
                          <strong>缓存保活 (Keepalive)</strong>
                          <span>降低 5 分钟缓存冷却后的重复输入消耗</span>
                        </div>
                        <Show
                          when={props.onToggleCacheKeepalive}
                          fallback={
                            <span class="usage-pill">
                              {props.cacheKeepaliveEnabled ? "已开启" : "未开启"}
                            </span>
                          }
                        >
                          <label class="usage-mini-switch" aria-label="切换缓存保活">
                            <input
                              type="checkbox"
                              checked={Boolean(props.cacheKeepaliveEnabled)}
                              onChange={(e) =>
                                props.onToggleCacheKeepalive?.(e.currentTarget.checked)
                              }
                            />
                            <span class="usage-mini-slider" />
                          </label>
                        </Show>
                      </div>

                      <div class="usage-opt-row column">
                        <div class="usage-opt-head-inline">
                          <strong>自动压缩阈值 (Auto-Compact)</strong>
                          <span class="usage-opt-val">
                            {props.autoCompactTokens && props.autoCompactTokens > 0
                              ? `${formatTokenCount(props.autoCompactTokens)} tokens`
                              : "未启用"}
                          </span>
                        </div>
                        <Show
                          when={props.onChangeAutoCompactTokens}
                          fallback={
                            <Show when={props.onOpenSettings}>
                              <button
                                type="button"
                                class="usage-chip-btn"
                                onClick={() => props.onOpenSettings?.()}
                              >
                                <Settings size={11} />
                                前往通用设置调整阈值
                              </button>
                            </Show>
                          }
                        >
                          <div class="usage-preset-pills" role="group" aria-label="自动压缩阈值预设">
                            <For each={COMPACT_PRESETS}>
                              {(preset) => {
                                const active = () => (props.autoCompactTokens ?? 0) === preset.tokens;
                                return (
                                  <button
                                    type="button"
                                    class="usage-preset-pill"
                                    classList={{ active: active() }}
                                    onClick={() => props.onChangeAutoCompactTokens?.(preset.tokens)}
                                  >
                                    {preset.label}
                                  </button>
                                );
                              }}
                            </For>
                          </div>
                        </Show>
                      </div>
                    </div>
                  </section>

                  {/* Collapsible Raw Model Variant Accordion */}
                  <Show when={activeModels().length > 0}>
                    <section class="usage-card usage-raw-models-card">
                      <button
                        type="button"
                        class="usage-accordion-toggle"
                        aria-expanded={rawModelsExpanded()}
                        onClick={() => setRawModelsExpanded(!rawModelsExpanded())}
                      >
                        <span class="usage-accordion-left">
                          <Show
                            when={rawModelsExpanded()}
                            fallback={<ChevronRight size={13} />}
                          >
                            <ChevronDown size={13} />
                          </Show>
                          <span>
                            查看全部原始模型配额明细 ({modelsWithQuota().length > 0 ? modelsWithQuota().length : activeModels().length} 个变体)
                          </span>
                        </span>
                        <span class="usage-accordion-hint">
                          {rawModelsExpanded() ? "收起" : "展开"}
                        </span>
                      </button>

                      <Show when={rawModelsExpanded()}>
                        <Show
                          when={modelsWithQuota().length > 0}
                          fallback={
                            <p class="usage-muted">
                              当前语言服务器已返回 {activeModels().length} 个可用模型变体，但未附带细分剩余百分比字段。
                            </p>
                          }
                        >
                          <div class="usage-model-list">
                            <For each={modelsWithQuota()}>
                              {(item) => {
                                const frac = () => item.remainingFraction ?? 0;
                                const pct = () => clampPct(frac());
                                const tone = () => quotaTone(frac(), lowThreshold());
                                const isLow = () => pct() <= lowThreshold();
                                const reset = () => formatResetTime(item.resetTime, nowMs(), false);
                                return (
                                  <div class="usage-model-row" classList={{ "is-low": isLow() }}>
                                    <div class="usage-model-top">
                                      <div class="usage-model-label-group">
                                        <span class="usage-model-label" title={item.id}>
                                          {item.label}
                                        </span>
                                      </div>
                                      <span class={`usage-pct tone-${tone()}`}>{pct()}%</span>
                                    </div>
                                    <div class="usage-bar-track">
                                      <div
                                        class={`usage-bar-fill tone-${tone()}`}
                                        style={{ width: `${pct()}%` }}
                                      />
                                    </div>
                                    <Show when={reset()}>
                                      <div class="usage-reset-meta">
                                        <Clock size={10} />
                                        <span>{reset()}</span>
                                      </div>
                                    </Show>
                                  </div>
                                );
                              }}
                            </For>
                          </div>
                        </Show>
                      </Show>
                    </section>
                  </Show>
                </>
              )}
            </Show>
          </>
        </Show>
      </div>
    </div>
  );
}
