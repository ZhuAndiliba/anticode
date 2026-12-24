import { createSignal, type Accessor } from "solid-js";

export type ThemeMode = "system" | "dark" | "light";
export type ResolvedTheme = "dark" | "light";
export type MotionLevel = "full" | "reduced";

export type ThemeChangeSnapshot = {
  resolved: ResolvedTheme;
  motionLevel: MotionLevel;
};

export type ThemeChangeListener = (snapshot: ThemeChangeSnapshot) => void;

const STORAGE_KEY = "ag-theme-mode";
const MOTION_STORAGE_KEY = "ag-motion-level";
const DARK_MEDIA_QUERY = "(prefers-color-scheme: dark)";

/**
 * Strict allowlist of CSS custom properties that theme plugins are permitted
 * to override on `:root`. Matches `src/styles/tokens.css` plus safe aliases.
 */
export const ALLOWED_THEME_TOKENS: ReadonlySet<string> = new Set([
  // Surfaces
  "--bg",
  "--bg-canvas",
  "--bg-rail",
  "--bg-surface",
  "--bg-elevated",
  "--bg-subtle",
  "--bg-hover",
  "--bg-active",
  "--bg-input",
  "--bg-code",
  "--bg-overlay",
  "--surface",
  "--surface-hover",
  "--panel",

  // Borders
  "--border",
  "--border-subtle",
  "--border-default",
  "--border-strong",
  "--border-focus",
  "--line",

  // Typography colors
  "--text",
  "--text-primary",
  "--text-secondary",
  "--text-muted",
  "--text-faint",
  "--text-on-accent",
  "--muted",
  "--dim",

  // Brand Accent
  "--accent",
  "--accent-hover",
  "--accent-soft",
  "--accent-border",
  "--accent-glow",

  // Monochrome Primary Actions & Workbench Surfaces
  "--btn-primary-bg",
  "--btn-primary-hover",
  "--btn-primary-fg",
  "--tool-panel-bg",
  "--shimmer-lo",
  "--shimmer-hi",

  // Semantic Status
  "--success",
  "--success-soft",
  "--success-border",
  "--warn",
  "--warn-soft",
  "--warn-border",
  "--danger",
  "--danger-soft",
  "--danger-border",

  // Elevation
  "--shadow-xs",
  "--shadow-sm",
  "--shadow-md",
  "--shadow-lg",
  "--shadow-dialog",

  // Radii
  "--radius-xs",
  "--radius-sm",
  "--radius-md",
  "--radius-lg",
  "--radius-xl",
  "--radius-pill",
  "--radius-card",

  // Motion & Typography
  "--ease-out",
  "--ease-spring",
  "--dur-fast",
  "--dur-base",
  "--dur-slow",
  "--font-sans",
  "--font-mono",
  "--code-font-size",
  "--code-line-height",

  // Reserved Theme Extension Hooks
  "--surface-alpha",
  "--backdrop-blur",
  "--user-bubble-bg",
  "--user-bubble-border",
  "--user-bubble-text",
  "--ambient-gradient",
  "--composer-beam",
  "--code-ligatures",
]);

const UNSAFE_CSS_VALUE_RE = /[;{}<>]|[\r\n\u0000-\u001f]|expression\s*\(|javascript\s*:/i;
const MAX_CSS_TOKEN_VALUE_LEN = 512;

export function isAllowedThemeToken(name: string): boolean {
  return ALLOWED_THEME_TOKENS.has(name);
}

function sanitizeTokenValue(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > MAX_CSS_TOKEN_VALUE_LEN) return null;
  if (UNSAFE_CSS_VALUE_RE.test(trimmed)) return null;
  return trimmed;
}

function isThemeMode(value: unknown): value is ThemeMode {
  return value === "system" || value === "dark" || value === "light";
}

function isMotionLevel(value: unknown): value is MotionLevel {
  return value === "full" || value === "reduced";
}

function readStoredMode(): ThemeMode {
  if (typeof window === "undefined") return "system";
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    return isThemeMode(raw) ? raw : "system";
  } catch {
    return "system";
  }
}

function readStoredMotionLevel(): MotionLevel {
  if (typeof window === "undefined") return "full";
  try {
    const raw = window.localStorage.getItem(MOTION_STORAGE_KEY);
    return isMotionLevel(raw) ? raw : "full";
  } catch {
    return "full";
  }
}

function readSystemDark(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return false;
  }
  return window.matchMedia(DARK_MEDIA_QUERY).matches;
}

const [modeSignal, setModeSignal] = createSignal<ThemeMode>(readStoredMode());
const [systemDarkSignal, setSystemDarkSignal] = createSignal<boolean>(readSystemDark());
const [motionLevelSignal, setMotionLevelSignal] = createSignal<MotionLevel>(readStoredMotionLevel());

export const themeMode: Accessor<ThemeMode> = modeSignal;

export const resolvedTheme: Accessor<ResolvedTheme> = () => {
  const mode = modeSignal();
  if (mode === "system") {
    return systemDarkSignal() ? "dark" : "light";
  }
  return mode;
};

export const motionLevel: Accessor<MotionLevel> = motionLevelSignal;

const themeListeners = new Set<ThemeChangeListener>();

function getThemeSnapshot(): ThemeChangeSnapshot {
  return {
    resolved: resolvedTheme(),
    motionLevel: motionLevelSignal(),
  };
}

function notifyThemeListeners(): void {
  const snapshot = getThemeSnapshot();
  for (const listener of Array.from(themeListeners)) {
    try {
      listener(snapshot);
    } catch (error) {
      console.error("[theme] subscriber error:", error);
    }
  }
}

export function subscribeThemeChanges(cb: ThemeChangeListener): () => void {
  themeListeners.add(cb);
  return () => {
    themeListeners.delete(cb);
  };
}

export const onThemeChange = subscribeThemeChanges;

function applyResolvedTheme(resolved: ResolvedTheme): void {
  if (typeof document === "undefined") return;
  const root = document.documentElement;
  root.dataset.theme = resolved;
  root.style.colorScheme = resolved;
}

function applyMotionLevel(level: MotionLevel): void {
  if (typeof document === "undefined") return;
  document.documentElement.dataset.motionLevel = level;
}

export function setThemeMode(next: ThemeMode): void {
  const prevResolved = resolvedTheme();
  const normalized: ThemeMode = isThemeMode(next) ? next : "system";
  setModeSignal(normalized);
  if (typeof window !== "undefined") {
    try {
      window.localStorage.setItem(STORAGE_KEY, normalized);
    } catch {
      // Ignore storage quota or privacy-mode errors.
    }
  }
  const nextResolved = resolvedTheme();
  applyResolvedTheme(nextResolved);
  if (nextResolved !== prevResolved) {
    notifyThemeListeners();
  }
}

export function setMotionLevel(next: MotionLevel): void {
  const prevMotion = motionLevelSignal();
  const normalized: MotionLevel = isMotionLevel(next) ? next : "full";
  setMotionLevelSignal(normalized);
  if (typeof window !== "undefined") {
    try {
      window.localStorage.setItem(MOTION_STORAGE_KEY, normalized);
    } catch {
      // Ignore storage quota or privacy-mode errors.
    }
  }
  applyMotionLevel(normalized);
  if (normalized !== prevMotion) {
    notifyThemeListeners();
  }
}

// ============================================================================
// Multi-owner Custom Theme Token Stack
// ============================================================================

const tokenOwnerOrder: string[] = [];
const tokenOwnerMap = new Map<string, Record<string, string>>();
const hostTokenOverrides = new Map<string, string>();
const appliedInlineTokenKeys = new Set<string>();

function computeEffectiveCustomTokens(): Record<string, string> {
  const merged: Record<string, string> = {};
  for (const ownerId of tokenOwnerOrder) {
    const owned = tokenOwnerMap.get(ownerId);
    if (!owned) continue;
    for (const [key, val] of Object.entries(owned)) {
      merged[key] = val;
    }
  }
  for (const [key, val] of hostTokenOverrides.entries()) {
    merged[key] = val;
  }
  return merged;
}

function syncCustomTokensToDom(): Record<string, string> {
  const effective = computeEffectiveCustomTokens();
  const style = typeof document !== "undefined" ? document.documentElement?.style : undefined;

  // Remove any previously applied token no longer owned by any active owner.
  for (const existingKey of Array.from(appliedInlineTokenKeys)) {
    if (!(existingKey in effective)) {
      style?.removeProperty(existingKey);
      appliedInlineTokenKeys.delete(existingKey);
    }
  }

  // Apply current effective tokens.
  for (const [key, val] of Object.entries(effective)) {
    style?.setProperty(key, val);
    appliedInlineTokenKeys.add(key);
  }

  return effective;
}

/**
 * Applies allowlisted CSS custom properties on `:root` on behalf of `ownerId`.
 * Non-allowlisted keys or unsafe values are silently rejected.
 * Returns the list of accepted token names.
 */
export function applyCustomThemeTokens(
  ownerId: string,
  tokens: Record<string, string>,
): string[] {
  const owner = ownerId.trim();
  if (!owner) return [];

  const filtered: Record<string, string> = {};
  const acceptedKeys: string[] = [];
  if (tokens && typeof tokens === "object") {
    for (const [rawKey, rawVal] of Object.entries(tokens)) {
      if (!isAllowedThemeToken(rawKey)) continue;
      const safeVal = sanitizeTokenValue(rawVal);
      if (safeVal === null) continue;
      filtered[rawKey] = safeVal;
      acceptedKeys.push(rawKey);
    }
  }

  const existingIdx = tokenOwnerOrder.indexOf(owner);
  if (existingIdx !== -1) {
    tokenOwnerOrder.splice(existingIdx, 1);
  }

  if (acceptedKeys.length > 0) {
    tokenOwnerOrder.push(owner);
    tokenOwnerMap.set(owner, filtered);
  } else {
    tokenOwnerMap.delete(owner);
  }

  syncCustomTokensToDom();
  return acceptedKeys;
}

/**
 * Removes all custom CSS tokens previously applied by `ownerId` and restores
 * any lower-priority owner's values (or stock stylesheet defaults).
 */
export function clearCustomThemeTokens(ownerId: string): void {
  const owner = ownerId.trim();
  if (!owner) return;

  const existingIdx = tokenOwnerOrder.indexOf(owner);
  if (existingIdx !== -1) {
    tokenOwnerOrder.splice(existingIdx, 1);
  }
  tokenOwnerMap.delete(owner);
  syncCustomTokensToDom();
}

export function getAppliedCustomThemeTokens(): Record<string, string> {
  return computeEffectiveCustomTokens();
}

/**
 * Applies host user preference CSS tokens (e.g. code typography) layered cleanly
 * alongside plugin theme tokens so theme plugins stay composable without being
 * clobbered or wiping out user font settings when activated/deactivated.
 * Pass `null` (or empty string) for a key to clear that host override and fall back
 * to the active theme plugin or `tokens.css`.
 */
export function applyHostThemeTokens(
  tokens: Record<string, string | null | undefined>,
): string[] {
  const applied: string[] = [];
  if (tokens && typeof tokens === "object") {
    for (const [rawKey, rawVal] of Object.entries(tokens)) {
      if (!isAllowedThemeToken(rawKey)) continue;
      if (rawVal === null || rawVal === undefined || rawVal === "") {
        hostTokenOverrides.delete(rawKey);
        continue;
      }
      const safeVal = sanitizeTokenValue(rawVal);
      if (safeVal === null) {
        hostTokenOverrides.delete(rawKey);
        continue;
      }
      hostTokenOverrides.set(rawKey, safeVal);
      applied.push(rawKey);
    }
  }
  syncCustomTokensToDom();
  return applied;
}

export function clearHostThemeTokens(): void {
  hostTokenOverrides.clear();
  syncCustomTokensToDom();
}

export function clearAllCustomThemeTokensForTest(): void {
  tokenOwnerOrder.length = 0;
  tokenOwnerMap.clear();
  hostTokenOverrides.clear();
  syncCustomTokensToDom();
}

let initialized = false;

export function initTheme(): void {
  const stored = readStoredMode();
  const storedMotion = readStoredMotionLevel();
  setModeSignal(stored);
  setMotionLevelSignal(storedMotion);
  setSystemDarkSignal(readSystemDark());
  applyResolvedTheme(resolvedTheme());
  applyMotionLevel(storedMotion);

  if (initialized || typeof window === "undefined") return;
  initialized = true;

  if (typeof window.matchMedia === "function") {
    const media = window.matchMedia(DARK_MEDIA_QUERY);
    const handleMediaChange = (event: MediaQueryListEvent) => {
      const prevResolved = resolvedTheme();
      setSystemDarkSignal(event.matches);
      if (modeSignal() === "system") {
        const nextResolved = event.matches ? "dark" : "light";
        applyResolvedTheme(nextResolved);
        if (nextResolved !== prevResolved) {
          notifyThemeListeners();
        }
      }
    };
    if (typeof media.addEventListener === "function") {
      media.addEventListener("change", handleMediaChange);
    } else if (typeof media.addListener === "function") {
      media.addListener(handleMediaChange);
    }
  }

  window.addEventListener("storage", (event) => {
    if (event.key === STORAGE_KEY) {
      const prevResolved = resolvedTheme();
      const next = isThemeMode(event.newValue) ? event.newValue : "system";
      setModeSignal(next);
      const nextResolved = resolvedTheme();
      applyResolvedTheme(nextResolved);
      if (nextResolved !== prevResolved) {
        notifyThemeListeners();
      }
    } else if (event.key === MOTION_STORAGE_KEY) {
      const prevMotion = motionLevelSignal();
      const nextMotion = isMotionLevel(event.newValue) ? event.newValue : "full";
      setMotionLevelSignal(nextMotion);
      applyMotionLevel(nextMotion);
      if (nextMotion !== prevMotion) {
        notifyThemeListeners();
      }
    }
  });
}
