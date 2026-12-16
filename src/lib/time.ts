export type RelativeTimeLabels = {
  justNow: string;
  minutes: (n: number) => string;
  hours: (n: number) => string;
  yesterday: string;
  days: (n: number) => string;
};

/** 超过 absoluteAfterDays 天后改用 MM-DD 形式的日期。 */
export function formatRelativeTime(
  iso: string | null | undefined,
  labels: RelativeTimeLabels,
  absoluteAfterDays = Infinity,
): string {
  if (!iso) return "";
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return "";
  const diffSec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  if (diffSec < 45) return labels.justNow;
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return labels.minutes(diffMin);
  const diffHour = Math.floor(diffMin / 60);
  if (diffHour < 24) return labels.hours(diffHour);
  const diffDay = Math.floor(diffHour / 24);
  if (diffDay === 1) return labels.yesterday;
  if (diffDay < absoluteAfterDays) return labels.days(diffDay);
  const date = new Date(ms);
  const mm = String(date.getMonth() + 1).padStart(2, "0");
  const dd = String(date.getDate()).padStart(2, "0");
  return `${mm}-${dd}`;
}
