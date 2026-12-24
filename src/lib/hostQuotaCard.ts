import type { QuotaBucketItem, UserQuotaSummary } from "../types";

export type QuotaTone = "ok" | "warn" | "danger";

export type HostQuotaWindowView = {
  pct: number;
  resetLabel: string;
  isReset: boolean;
  tone: QuotaTone;
};

export type HostQuotaPoolView = {
  key: string;
  label: string;
  fiveHour: HostQuotaWindowView | null;
  weekly: HostQuotaWindowView | null;
};

export type HostQuotaModelView = {
  id: string;
  label: string;
  pct: number;
  resetLabel: string;
  tone: QuotaTone;
};

export type HostQuotaCreditView = {
  kind: "prompt" | "flow";
  remaining: number;
  monthly: number | null;
  pct: number | null;
  tone: QuotaTone;
};

export type HostQuotaCardModel = {
  displayName: string;
  email: string;
  avatarUrl: string | null;
  initial: string;
  hasQuota: boolean;
  pools: HostQuotaPoolView[];
  fallbackModels: HostQuotaModelView[];
  credits: HostQuotaCreditView[];
};

export type PopoverRect = {
  top: number;
  left: number;
  right: number;
  bottom: number;
  width: number;
  height: number;
};

export type PopoverPosition = {
  left: number;
  top: number;
  placement: "right" | "bottom";
};

export function clampQuotaPercent(value: number | null | undefined): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(100, Math.round(value)));
}

export function quotaRemainingTone(pct: number): QuotaTone {
  if (pct <= 15) return "danger";
  if (pct <= 35) return "warn";
  return "ok";
}

export function sanitizeInlineAvatarUrl(url: string | null | undefined): string | null {
  if (typeof url !== "string") return null;
  const trimmed = url.trim();
  if (!trimmed) return null;
  if (/^data:image\/(?:png|jpeg|webp|gif);base64,[A-Za-z0-9+/=]+$/i.test(trimmed)) {
    return trimmed;
  }
  return null;
}

export function accountInitialOf(
  quota: Pick<UserQuotaSummary, "accountName" | "email"> | null | undefined,
  hostLabel: string,
): string {
  const raw = (quota?.accountName || quota?.email || hostLabel || "A").trim();
  const first = Array.from(raw)[0] ?? "A";
  return /[a-z]/.test(first) ? first.toUpperCase() : first;
}

export function formatShortResetCountdown(
  rawResetTime: string | null | undefined,
  nowMs = Date.now(),
  resetReadyLabel = "已重置",
): string {
  if (!rawResetTime) return "";
  const ms = Date.parse(rawResetTime);
  if (!Number.isFinite(ms)) return "";
  const diffMs = ms - nowMs;
  if (diffMs <= 0) return resetReadyLabel;
  const totalMins = Math.max(1, Math.ceil(diffMs / 60_000));
  const days = Math.floor(totalMins / 1440);
  const hours = Math.floor((totalMins % 1440) / 60);
  const mins = totalMins % 60;
  if (days > 0) return hours > 0 ? `${days}d ${hours}h` : `${days}d`;
  if (hours > 0) return mins > 0 ? `${hours}h ${mins}m` : `${hours}h`;
  return `${mins}m`;
}

export function resolveHostQuotaWindow(
  bucket: QuotaBucketItem | null | undefined,
  nowMs = Date.now(),
  resetReadyLabel = "已重置",
): HostQuotaWindowView | null {
  if (!bucket) return null;
  const resetMs = bucket.resetTime ? Date.parse(bucket.resetTime) : Number.NaN;
  const isLiveReset =
    Boolean(bucket.isReset) ||
    (Number.isFinite(resetMs) &&
      nowMs >= resetMs &&
      (bucket.remainingFraction == null || bucket.remainingFraction < 1));
  if (isLiveReset) {
    return {
      pct: 100,
      resetLabel: resetReadyLabel,
      isReset: true,
      tone: "ok",
    };
  }
  if (typeof bucket.remainingFraction !== "number" || !Number.isFinite(bucket.remainingFraction)) {
    return null;
  }
  const pct = clampQuotaPercent(bucket.remainingFraction * 100);
  return {
    pct,
    resetLabel: formatShortResetCountdown(bucket.resetTime, nowMs, resetReadyLabel),
    isReset: false,
    tone: quotaRemainingTone(pct),
  };
}

export function buildHostQuotaCardModel(
  quota: UserQuotaSummary | null | undefined,
  hostLabel: string,
  nowMs = Date.now(),
  resetReadyLabel = "已重置",
): HostQuotaCardModel {
  const displayName = (quota?.accountName || hostLabel || "").trim() || hostLabel;
  const email = (quota?.email || "").trim();
  const avatarUrl = sanitizeInlineAvatarUrl(quota?.avatarUrl);
  const initial = accountInitialOf(quota, hostLabel);

  if (!quota) {
    return {
      displayName,
      email,
      avatarUrl,
      initial,
      hasQuota: false,
      pools: [],
      fallbackModels: [],
      credits: [],
    };
  }

  const pools: HostQuotaPoolView[] = [];
  for (const pool of quota.quotaPools ?? []) {
    const fiveHour = resolveHostQuotaWindow(pool.window5h, nowMs, resetReadyLabel);
    const weekly = resolveHostQuotaWindow(pool.windowWeekly, nowMs, resetReadyLabel);
    if (!fiveHour && !weekly) continue;
    pools.push({
      key: pool.key,
      label: pool.label || pool.displayName || pool.key,
      fiveHour,
      weekly,
    });
  }

  const fallbackModels: HostQuotaModelView[] = [];
  if (pools.length === 0) {
    for (const model of quota.models ?? []) {
      if (model.disabled) continue;
      if (typeof model.remainingFraction !== "number" || !Number.isFinite(model.remainingFraction)) {
        continue;
      }
      const pct = clampQuotaPercent(model.remainingFraction * 100);
      fallbackModels.push({
        id: model.id,
        label: model.label || model.id,
        pct,
        resetLabel: formatShortResetCountdown(model.resetTime, nowMs, resetReadyLabel),
        tone: quotaRemainingTone(pct),
      });
      if (fallbackModels.length >= 6) break;
    }
  }

  const credits: HostQuotaCreditView[] = [];
  if (pools.length === 0 && fallbackModels.length === 0) {
    if (
      typeof quota.promptCreditsRemaining === "number" &&
      Number.isFinite(quota.promptCreditsRemaining)
    ) {
      const monthly =
        typeof quota.promptCreditsMonthly === "number" && quota.promptCreditsMonthly > 0
          ? quota.promptCreditsMonthly
          : null;
      const pct = monthly != null ? clampQuotaPercent((quota.promptCreditsRemaining / monthly) * 100) : null;
      credits.push({
        kind: "prompt",
        remaining: quota.promptCreditsRemaining,
        monthly,
        pct,
        tone: pct != null ? quotaRemainingTone(pct) : "ok",
      });
    }
    if (
      typeof quota.flowCreditsRemaining === "number" &&
      Number.isFinite(quota.flowCreditsRemaining)
    ) {
      const monthly =
        typeof quota.flowCreditsMonthly === "number" && quota.flowCreditsMonthly > 0
          ? quota.flowCreditsMonthly
          : null;
      const pct = monthly != null ? clampQuotaPercent((quota.flowCreditsRemaining / monthly) * 100) : null;
      credits.push({
        kind: "flow",
        remaining: quota.flowCreditsRemaining,
        monthly,
        pct,
        tone: pct != null ? quotaRemainingTone(pct) : "ok",
      });
    }
  }

  return {
    displayName,
    email,
    avatarUrl,
    initial,
    hasQuota: true,
    pools,
    fallbackModels,
    credits,
  };
}

export function computePopoverPosition(
  anchor: PopoverRect,
  viewport: { width: number; height: number },
  card: { width: number; height: number },
  margin = 10,
  gap = 10,
): PopoverPosition {
  const maxLeft = Math.max(margin, viewport.width - card.width - margin);
  const maxTop = Math.max(margin, viewport.height - card.height - margin);

  // Prefer placing to the right of the sidebar avatar so the sidebar list remains visible
  if (anchor.right + gap + card.width <= viewport.width - margin) {
    const left = Math.max(margin, Math.min(maxLeft, anchor.right + gap));
    const top = Math.max(margin, Math.min(maxTop, anchor.top - 8));
    return { left: Math.round(left), top: Math.round(top), placement: "right" };
  }

  // Fallback below the anchor when viewport is narrow
  const left = Math.max(margin, Math.min(maxLeft, anchor.right - card.width));
  const preferredBottomTop = anchor.bottom + gap;
  const top =
    preferredBottomTop + card.height <= viewport.height - margin
      ? preferredBottomTop
      : Math.max(margin, Math.min(maxTop, anchor.top - card.height - gap));

  return { left: Math.round(left), top: Math.round(top), placement: "bottom" };
}
