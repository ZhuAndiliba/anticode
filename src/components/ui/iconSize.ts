/**
 * Unified icon sizing scale matching `--icon-xs` / `--icon-sm` / `--icon-md` / `--icon-lg`
 * in `src/styles/tokens.css`.
 */
export const ICON_SIZE = {
  xs: 12,
  sm: 14,
  md: 16,
  lg: 20,
} as const;

export type IconSizeKey = keyof typeof ICON_SIZE;
export type IconSizePx = (typeof ICON_SIZE)[IconSizeKey];
