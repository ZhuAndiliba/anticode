export function closestVerticalItem(
  count: number,
  y: number,
  bounds: (index: number) => { top: number; bottom: number },
): number {
  let lo = 0;
  let hi = count;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (bounds(mid).bottom < y) lo = mid + 1;
    else hi = mid;
  }
  if (lo === 0 || lo === count) return Math.min(lo, count - 1);
  return Math.max(0, bounds(lo).top - y) >= y - bounds(lo - 1).bottom ? lo - 1 : lo;
}
