import { createSignal, type Accessor } from "solid-js";

export type ThemeMode = "system" | "dark" | "light";
export type ResolvedTheme = "dark" | "light";
export type ThemeTokenOverrides = Record<string, string>;
export type MotionLevel = "full" | "reduced";

const STORAGE_KEY = "ag-theme-mode";
const MOTION_STORAGE_KEY = "ag-motion-level";
const DARK_MEDIA_QUERY = "(prefers-color-scheme: dark)";
const VALID_CSS_VAR_RE = /^--[a-zA-Z0-9_-]+$/;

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
const [activeThemePresetSignal, setActiveThemePresetSignal] = createSignal<string>("default");
const [motionLevelSignal, setMotionLevelSignal] = createSignal<MotionLevel>(readStoredMotionLevel());

const appliedCustomTokens = new Set<string>();

export const themeMode: Accessor<ThemeMode> = modeSignal;
export const activeThemePreset: Accessor<string> = activeThemePresetSignal;
export const motionLevel: Accessor<MotionLevel> = motionLevelSignal;

export const resolvedTheme: Accessor<ResolvedTheme> = () => {
  const mode = modeSignal();
  if (mode === "system") {
    return systemDarkSignal() ? "dark" : "light";
  }
  return mode;
};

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

export function clearCustomThemeTokens(): void {
  if (typeof document !== "undefined") {
    const root = document.documentElement;
    for (const prop of appliedCustomTokens) {
      root.style.removeProperty(prop);
    }
    root.dataset.themePreset = "default";
  }
  appliedCustomTokens.clear();
  setActiveThemePresetSignal("default");
}

export function applyCustomThemeTokens(
  presetId: string,
  tokens: ThemeTokenOverrides,
): void {
  const normalizedPreset = presetId.trim() || "default";
  if (typeof document !== "undefined") {
    const root = document.documentElement;
    for (const prop of appliedCustomTokens) {
      root.style.removeProperty(prop);
    }
    appliedCustomTokens.clear();

    for (const [rawKey, value] of Object.entries(tokens)) {
      if (typeof value !== "string") continue;
      const prop = rawKey.startsWith("--") ? rawKey : `--${rawKey}`;
      if (!VALID_CSS_VAR_RE.test(prop)) continue;
      root.style.setProperty(prop, value);
      appliedCustomTokens.add(prop);
    }
    root.dataset.themePreset = normalizedPreset;
  } else {
    appliedCustomTokens.clear();
  }
  setActiveThemePresetSignal(normalizedPreset);
}

export function setMotionLevel(level: MotionLevel): void {
  const normalized: MotionLevel = isMotionLevel(level) ? level : "full";
  setMotionLevelSignal(normalized);
  if (typeof window !== "undefined") {
    try {
      window.localStorage.setItem(MOTION_STORAGE_KEY, normalized);
    } catch {
      // Ignore storage quota or privacy-mode errors.
    }
  }
  applyMotionLevel(normalized);
}

export function setThemeMode(next: ThemeMode): void {
  const normalized: ThemeMode = isThemeMode(next) ? next : "system";
  setModeSignal(normalized);
  if (typeof window !== "undefined") {
    try {
      window.localStorage.setItem(STORAGE_KEY, normalized);
    } catch {
      // Ignore storage quota or privacy-mode errors.
    }
  }
  applyResolvedTheme(resolvedTheme());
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
      setSystemDarkSignal(event.matches);
      if (modeSignal() === "system") {
        applyResolvedTheme(event.matches ? "dark" : "light");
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
      const next = isThemeMode(event.newValue) ? event.newValue : "system";
      setModeSignal(next);
      applyResolvedTheme(resolvedTheme());
    } else if (event.key === MOTION_STORAGE_KEY) {
      const nextMotion = isMotionLevel(event.newValue) ? event.newValue : "full";
      setMotionLevelSignal(nextMotion);
      applyMotionLevel(nextMotion);
    }
  });
}
