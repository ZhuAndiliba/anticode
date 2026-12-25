export type ThemePolarity = "dark" | "light";

export type RgbTuple = readonly [number, number, number];
export type RgbaTuple = readonly [number, number, number, number];

export interface HostThemeTokens {
  bgCanvas?: string | null;
  bgSurface?: string | null;
  bgSubtle?: string | null;
  bgCode?: string | null;
  borderDefault?: string | null;
  textPrimary?: string | null;
  textMuted?: string | null;
  accent?: string | null;
  success?: string | null;
  warn?: string | null;
  danger?: string | null;
}

export interface MonacoTokenRule {
  token: string;
  foreground: string;
  fontStyle?: string;
}

export interface MonacoThemeData {
  base: "vs" | "vs-dark";
  inherit: boolean;
  rules: MonacoTokenRule[];
  colors: Record<string, string>;
}

export interface XTermThemeData {
  background: string;
  foreground: string;
  cursor: string;
  cursorAccent: string;
  selectionBackground: string;
  selectionForeground: string;
  black: string;
  red: string;
  green: string;
  yellow: string;
  blue: string;
  magenta: string;
  cyan: string;
  white: string;
  brightBlack: string;
  brightRed: string;
  brightGreen: string;
  brightYellow: string;
  brightBlue: string;
  brightMagenta: string;
  brightCyan: string;
  brightWhite: string;
}

export interface ResolvedHostPalette {
  bgCanvas: string;
  bgSurface: string;
  bgSubtle: string;
  bgCode: string;
  borderDefault: string;
  textPrimary: string;
  textMuted: string;
  accent: string;
  success: string;
  warn: string;
  danger: string;
}

export const DEFAULT_BACKDROP_HEX: Readonly<Record<ThemePolarity, string>> = Object.freeze({
  dark: "#121215",
  light: "#ffffff",
});

export const DEFAULT_HOST_PALETTE: Readonly<Record<ThemePolarity, Readonly<ResolvedHostPalette>>> = Object.freeze({
  dark: Object.freeze({
    bgCanvas: "#121215",
    bgSurface: "#1e1e23",
    bgSubtle: "#17171b",
    bgCode: "#17171b",
    borderDefault: "#32323a",
    textPrimary: "#f4f4f5",
    textMuted: "#8e8e98",
    accent: "#6b83ff",
    success: "#3dd68c",
    warn: "#f0b24a",
    danger: "#f26d63",
  }),
  light: Object.freeze({
    bgCanvas: "#ffffff",
    bgSurface: "#ffffff",
    bgSubtle: "#f4f4f5",
    bgCode: "#f7f7f8",
    borderDefault: "#e4e4e7",
    textPrimary: "#18181b",
    textMuted: "#71717a",
    accent: "#4560f5",
    success: "#1f9d63",
    warn: "#c77d17",
    danger: "#d6453a",
  }),
});

function clampNumber(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, value));
}

function clampByte(value: number): number {
  return Math.round(clampNumber(value, 0, 255));
}

function byteToHex(value: number): string {
  return clampByte(value).toString(16).padStart(2, "0");
}

export function rgbToHex(rgb: RgbTuple): string {
  return `#${byteToHex(rgb[0])}${byteToHex(rgb[1])}${byteToHex(rgb[2])}`;
}

export function withHexAlpha(hex6: string, alpha: number): string {
  const parsed = parseCssColor(hex6);
  const rgb: RgbTuple = parsed ? [parsed[0], parsed[1], parsed[2]] : [0, 0, 0];
  const aByte = clampByte(clampNumber(alpha, 0, 1) * 255);
  return `${rgbToHex(rgb)}${byteToHex(aByte)}`;
}

function parseRgbChannel(raw: string): number | null {
  const token = raw.trim();
  if (!token) return null;
  if (token.endsWith("%")) {
    const pct = Number(token.slice(0, -1));
    if (!Number.isFinite(pct)) return null;
    return clampByte((pct / 100) * 255);
  }
  const num = Number(token);
  if (!Number.isFinite(num)) return null;
  return clampByte(num);
}

function parseAlphaChannel(raw: string): number | null {
  const token = raw.trim();
  if (!token) return null;
  if (token.endsWith("%")) {
    const pct = Number(token.slice(0, -1));
    if (!Number.isFinite(pct)) return null;
    return clampNumber(pct / 100, 0, 1);
  }
  const num = Number(token);
  if (!Number.isFinite(num)) return null;
  return clampNumber(num, 0, 1);
}

/**
 * 解析常见 CSS 颜色值（#RGB / #RGBA / #RRGGBB / #RRGGBBAA / rgb(...) / rgba(...) / transparent）。
 * 无法识别的表达式（如空值、非法色值、未求值的函数等）统一返回 null。
 */
export function parseCssColor(raw: string | null | undefined): RgbaTuple | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) return null;

  if (trimmed === "transparent") {
    return [0, 0, 0, 0];
  }

  if (trimmed.startsWith("#")) {
    const hex = trimmed.slice(1);
    if (!/^[0-9a-f]+$/.test(hex)) return null;
    if (hex.length === 3 || hex.length === 4) {
      const r = parseInt(hex[0] + hex[0], 16);
      const g = parseInt(hex[1] + hex[1], 16);
      const b = parseInt(hex[2] + hex[2], 16);
      const a = hex.length === 4 ? parseInt(hex[3] + hex[3], 16) / 255 : 1;
      return [r, g, b, a];
    }
    if (hex.length === 6 || hex.length === 8) {
      const r = parseInt(hex.slice(0, 2), 16);
      const g = parseInt(hex.slice(2, 4), 16);
      const b = parseInt(hex.slice(4, 6), 16);
      const a = hex.length === 8 ? parseInt(hex.slice(6, 8), 16) / 255 : 1;
      return [r, g, b, a];
    }
    return null;
  }

  const fnMatch = trimmed.match(/^rgba?\(\s*([^)]+)\s*\)$/);
  if (!fnMatch) return null;

  const inner = fnMatch[1].trim();
  if (!inner) return null;

  // 支持逗号语法 rgb(r, g, b[, a]) 与 CSS Color 4 空格/斜杠语法 rgb(r g b [/ a])
  let rgbParts: string[];
  let alphaRaw: string | undefined;

  if (inner.includes(",")) {
    if (inner.includes("/")) return null;
    const parts = inner.split(",").map((p) => p.trim());
    if (parts.length !== 3 && parts.length !== 4) return null;
    rgbParts = parts.slice(0, 3);
    alphaRaw = parts[3];
  } else {
    const slashParts = inner.split("/");
    if (slashParts.length > 2) return null;
    rgbParts = slashParts[0].trim().split(/\s+/).filter(Boolean);
    if (rgbParts.length !== 3) return null;
    alphaRaw = slashParts[1]?.trim();
    if (slashParts.length === 2 && !alphaRaw) return null;
  }

  const r = parseRgbChannel(rgbParts[0]);
  const g = parseRgbChannel(rgbParts[1]);
  const b = parseRgbChannel(rgbParts[2]);
  if (r === null || g === null || b === null) return null;

  const a = alphaRaw === undefined ? 1 : parseAlphaChannel(alphaRaw);
  if (a === null) return null;

  return [r, g, b, a];
}

export function compositeRgbaOverRgb(fg: RgbaTuple, bg: RgbTuple): RgbTuple {
  const alpha = clampNumber(fg[3], 0, 1);
  if (alpha >= 1) return [clampByte(fg[0]), clampByte(fg[1]), clampByte(fg[2])];
  if (alpha <= 0) return [clampByte(bg[0]), clampByte(bg[1]), clampByte(bg[2])];
  const inv = 1 - alpha;
  return [
    clampByte(fg[0] * alpha + bg[0] * inv),
    clampByte(fg[1] * alpha + bg[1] * inv),
    clampByte(fg[2] * alpha + bg[2] * inv),
  ];
}

export function mixRgb(a: RgbTuple, b: RgbTuple, ratio: number): RgbTuple {
  const t = clampNumber(ratio, 0, 1);
  return [
    clampByte(a[0] + (b[0] - a[0]) * t),
    clampByte(a[1] + (b[1] - a[1]) * t),
    clampByte(a[2] + (b[2] - a[2]) * t),
  ];
}

export function mixHex(hexA: string, hexB: string, ratio: number): string {
  const parsedA = parseCssColor(hexA);
  const parsedB = parseCssColor(hexB);
  if (!parsedA && !parsedB) return "#000000";
  if (!parsedA) return rgbToHex([parsedB![0], parsedB![1], parsedB![2]]);
  if (!parsedB) return rgbToHex([parsedA[0], parsedA[1], parsedA[2]]);
  return rgbToHex(mixRgb([parsedA[0], parsedA[1], parsedA[2]], [parsedB[0], parsedB[1], parsedB[2]], ratio));
}

function linearChannel(channel: number): number {
  const s = clampNumber(channel, 0, 255) / 255;
  return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
}

export function relativeLuminance(rgb: RgbTuple): number {
  return 0.2126 * linearChannel(rgb[0]) + 0.7152 * linearChannel(rgb[1]) + 0.0722 * linearChannel(rgb[2]);
}

export function contrastRatio(hexA: string, hexB: string): number {
  const a = parseCssColor(hexA);
  const b = parseCssColor(hexB);
  if (!a || !b) return 1;
  const lumA = relativeLuminance([a[0], a[1], a[2]]);
  const lumB = relativeLuminance([b[0], b[1], b[2]]);
  const lighter = Math.max(lumA, lumB);
  const darker = Math.min(lumA, lumB);
  return (lighter + 0.05) / (darker + 0.05);
}

/**
 * 将任意 CSS 颜色值安全合成/规整为不透明 #rrggbb。
 * 半透明色按当前 isDark 对应的不透明基色（或显式 backdrop）进行 alpha compositing，
 * 无效值安全回退为 fallback。
 */
export function resolveOpaqueHex(
  raw: string | null | undefined,
  options: {
    isDark: boolean;
    fallback: string;
    backdrop?: string;
  },
): string {
  const polarity: ThemePolarity = options.isDark ? "dark" : "light";
  const defaultBackdrop = parseCssColor(DEFAULT_BACKDROP_HEX[polarity])!;
  const parsedBackdrop = options.backdrop ? parseCssColor(options.backdrop) : null;
  const backdropRgb: RgbTuple = parsedBackdrop
    ? compositeRgbaOverRgb(parsedBackdrop, [defaultBackdrop[0], defaultBackdrop[1], defaultBackdrop[2]])
    : [defaultBackdrop[0], defaultBackdrop[1], defaultBackdrop[2]];

  const parsedFallback = parseCssColor(options.fallback);
  const safeFallbackHex = parsedFallback
    ? rgbToHex(compositeRgbaOverRgb(parsedFallback, backdropRgb))
    : DEFAULT_BACKDROP_HEX[polarity];

  const parsed = parseCssColor(raw);
  if (!parsed) return safeFallbackHex;

  return rgbToHex(compositeRgbaOverRgb(parsed, backdropRgb));
}

function ensureReadableHex(candidate: string, background: string, fallback: string, minRatio: number): string {
  if (contrastRatio(candidate, background) >= minRatio) return candidate;
  if (contrastRatio(fallback, background) >= minRatio) return fallback;
  return candidate;
}

/**
 * 将宿主原始 Token（可能包含 rgba、#RGB、空值或异常字符串）安全解析为全不透明色板。
 */
export function resolveHostPalette(mode: ThemePolarity, tokens?: HostThemeTokens | null): ResolvedHostPalette {
  const isDark = mode === "dark";
  const defaults = DEFAULT_HOST_PALETTE[mode];
  const baseBackdrop = DEFAULT_BACKDROP_HEX[mode];

  const bgCanvas = resolveOpaqueHex(tokens?.bgCanvas, {
    isDark,
    fallback: defaults.bgCanvas,
    backdrop: baseBackdrop,
  });
  const bgSurface = resolveOpaqueHex(tokens?.bgSurface, {
    isDark,
    fallback: defaults.bgSurface,
    backdrop: bgCanvas,
  });
  const bgSubtle = resolveOpaqueHex(tokens?.bgSubtle, {
    isDark,
    fallback: defaults.bgSubtle,
    backdrop: bgCanvas,
  });
  const bgCode = resolveOpaqueHex(tokens?.bgCode ?? tokens?.bgCanvas, {
    isDark,
    fallback: defaults.bgCode,
    backdrop: baseBackdrop,
  });
  const borderDefault = resolveOpaqueHex(tokens?.borderDefault, {
    isDark,
    fallback: defaults.borderDefault,
    backdrop: bgCanvas,
  });
  const textPrimary = resolveOpaqueHex(tokens?.textPrimary, {
    isDark,
    fallback: defaults.textPrimary,
    backdrop: bgCanvas,
  });
  const textMuted = resolveOpaqueHex(tokens?.textMuted, {
    isDark,
    fallback: defaults.textMuted,
    backdrop: bgCanvas,
  });
  const accent = resolveOpaqueHex(tokens?.accent, {
    isDark,
    fallback: defaults.accent,
    backdrop: bgCanvas,
  });
  const success = resolveOpaqueHex(tokens?.success, {
    isDark,
    fallback: defaults.success,
    backdrop: bgCanvas,
  });
  const warn = resolveOpaqueHex(tokens?.warn, {
    isDark,
    fallback: defaults.warn,
    backdrop: bgCanvas,
  });
  const danger = resolveOpaqueHex(tokens?.danger, {
    isDark,
    fallback: defaults.danger,
    backdrop: bgCanvas,
  });

  return {
    bgCanvas,
    bgSurface,
    bgSubtle,
    bgCode,
    borderDefault,
    textPrimary,
    textMuted,
    accent,
    success,
    warn,
    danger,
  };
}

function stripHash(hex: string): string {
  return hex.startsWith("#") ? hex.slice(1) : hex;
}

/**
 * 基于宿主语义 Token 构造 Monaco `ag-light` / `ag-dark` 主题色表。
 */
export function buildMonacoThemeData(mode: ThemePolarity, tokens?: HostThemeTokens | null): MonacoThemeData {
  const isDark = mode === "dark";
  const palette = resolveHostPalette(mode, tokens);
  const defaults = DEFAULT_HOST_PALETTE[mode];

  const lineHighlightBackground =
    palette.bgSubtle === palette.bgCanvas
      ? mixHex(palette.bgCanvas, palette.textPrimary, isDark ? 0.05 : 0.035)
      : palette.bgSubtle;

  const commentHex = ensureReadableHex(palette.textMuted, palette.bgCanvas, defaults.textMuted, 2.4);
  const keywordHex = ensureReadableHex(palette.accent, palette.bgCanvas, defaults.accent, 3.0);
  const stringBase = isDark
    ? mixHex(palette.success, "#a7f3d0", 0.22)
    : mixHex(palette.success, "#14532d", 0.16);
  const stringHex = ensureReadableHex(stringBase, palette.bgCanvas, defaults.success, 3.0);
  const numberBase = isDark
    ? mixHex(palette.warn, "#fde68a", 0.18)
    : mixHex(palette.warn, "#7c2d12", 0.16);
  const numberHex = ensureReadableHex(numberBase, palette.bgCanvas, defaults.warn, 3.0);
  const typeBase = isDark
    ? mixHex("#76d7ea", palette.accent, 0.22)
    : mixHex("#0f6f8a", palette.accent, 0.2);
  const typeHex = ensureReadableHex(typeBase, palette.bgCanvas, isDark ? "#76d7ea" : "#0f6f8a", 3.0);

  return {
    base: isDark ? "vs-dark" : "vs",
    inherit: true,
    rules: [
      { token: "comment", foreground: stripHash(commentHex), fontStyle: "italic" },
      { token: "keyword", foreground: stripHash(keywordHex) },
      { token: "string", foreground: stripHash(stringHex) },
      { token: "number", foreground: stripHash(numberHex) },
      { token: "type", foreground: stripHash(typeHex) },
    ],
    colors: {
      "editor.background": palette.bgCanvas,
      "editor.foreground": palette.textPrimary,
      "editor.lineHighlightBackground": lineHighlightBackground,
      "editor.lineHighlightBorder": "#00000000",
      "editor.selectionBackground": mixHex(palette.bgCanvas, palette.accent, isDark ? 0.30 : 0.22),
      "editor.inactiveSelectionBackground": mixHex(palette.bgCanvas, palette.accent, isDark ? 0.16 : 0.11),
      "editorCursor.foreground": palette.accent,
      "editorLineNumber.foreground": mixHex(palette.bgCanvas, palette.textMuted, isDark ? 0.72 : 0.78),
      "editorLineNumber.activeForeground": mixHex(palette.textPrimary, palette.textMuted, 0.25),
      "editorGutter.background": palette.bgCanvas,
      "editorIndentGuide.background1": mixHex(palette.bgCanvas, palette.borderDefault, isDark ? 0.65 : 0.75),
      "editorIndentGuide.activeBackground1": mixHex(palette.borderDefault, palette.textMuted, 0.35),
      "editorWidget.background": palette.bgSurface,
      "editorWidget.border": palette.borderDefault,
      "editorSuggestWidget.background": palette.bgSurface,
      "editorSuggestWidget.border": palette.borderDefault,
      "editorSuggestWidget.selectedBackground": mixHex(palette.bgSurface, palette.accent, isDark ? 0.22 : 0.14),
      "input.background": palette.bgSubtle,
      "input.border": palette.borderDefault,
      "scrollbarSlider.background": withHexAlpha(palette.textMuted, isDark ? 0.27 : 0.20),
      "scrollbarSlider.hoverBackground": withHexAlpha(palette.textMuted, isDark ? 0.42 : 0.34),
      "scrollbarSlider.activeBackground": withHexAlpha(palette.accent, isDark ? 0.54 : 0.40),
      "diffEditor.insertedLineBackground": withHexAlpha(palette.success, isDark ? 0.12 : 0.10),
      "diffEditor.insertedTextBackground": withHexAlpha(palette.success, isDark ? 0.24 : 0.20),
      "diffEditor.removedLineBackground": withHexAlpha(palette.danger, isDark ? 0.12 : 0.10),
      "diffEditor.removedTextBackground": withHexAlpha(palette.danger, isDark ? 0.24 : 0.20),
      "diffEditor.border": palette.borderDefault,
    },
  };
}

/**
 * 基于宿主语义 Token 构造 xterm.js 主题色表（全部输出不透明 #rrggbb，杜绝半透明 canvas 残影）。
 */
export function buildXTermTheme(mode: ThemePolarity, tokens?: HostThemeTokens | null): XTermThemeData {
  const isDark = mode === "dark";
  const palette = resolveHostPalette(mode, tokens);

  const background = palette.bgCode;
  const foreground = palette.textPrimary;
  const cursor = palette.accent;
  const selectionBackground = mixHex(background, palette.accent, isDark ? 0.34 : 0.22);

  const magenta = isDark
    ? mixHex("#cfa1f5", palette.textPrimary, 0.08)
    : mixHex("#8b3ec9", palette.textPrimary, 0.08);
  const cyan = isDark
    ? mixHex("#6ed7eb", palette.textPrimary, 0.08)
    : mixHex("#0c7489", palette.textPrimary, 0.08);

  return {
    background,
    foreground,
    cursor,
    cursorAccent: background,
    selectionBackground,
    selectionForeground: foreground,
    black: isDark ? mixHex(background, foreground, 0.10) : foreground,
    red: palette.danger,
    green: palette.success,
    yellow: palette.warn,
    blue: palette.accent,
    magenta,
    cyan,
    white: isDark ? mixHex(foreground, palette.textMuted, 0.20) : mixHex(palette.textMuted, foreground, 0.25),
    brightBlack: palette.textMuted,
    brightRed: isDark ? mixHex(palette.danger, "#ffffff", 0.22) : mixHex(palette.danger, "#000000", 0.10),
    brightGreen: isDark ? mixHex(palette.success, "#ffffff", 0.22) : mixHex(palette.success, "#000000", 0.10),
    brightYellow: isDark ? mixHex(palette.warn, "#ffffff", 0.22) : mixHex(palette.warn, "#000000", 0.10),
    brightBlue: isDark ? mixHex(palette.accent, "#ffffff", 0.22) : mixHex(palette.accent, "#000000", 0.10),
    brightMagenta: isDark
      ? mixHex("#e0bdf9", palette.textPrimary, 0.08)
      : mixHex("#a152e0", palette.textPrimary, 0.08),
    brightCyan: isDark
      ? mixHex("#9ee5f3", palette.textPrimary, 0.08)
      : mixHex("#118ea6", palette.textPrimary, 0.08),
    brightWhite: isDark ? mixHex(foreground, "#ffffff", 0.25) : foreground,
  };
}

/**
 * 从 CSSStyleDeclaration（默认 `getComputedStyle(document.documentElement)`）读取宿主语义 Token。
 */
export function readHostThemeTokens(
  styleSource?: Pick<CSSStyleDeclaration, "getPropertyValue"> | null,
): HostThemeTokens {
  let source = styleSource ?? null;
  if (!source && typeof document !== "undefined" && typeof getComputedStyle === "function" && document.documentElement) {
    source = getComputedStyle(document.documentElement);
  }
  if (!source) return {};

  const read = (name: string): string => source!.getPropertyValue(name).trim();

  return {
    bgCanvas: read("--bg-canvas"),
    bgSurface: read("--bg-surface"),
    bgSubtle: read("--bg-subtle"),
    bgCode: read("--bg-code"),
    borderDefault: read("--border-default"),
    textPrimary: read("--text-primary"),
    textMuted: read("--text-muted"),
    accent: read("--accent"),
    success: read("--success"),
    warn: read("--warn"),
    danger: read("--danger"),
  };
}

/**
 * 判断当前文档的明暗模式；优先读 `:root[data-theme]`，未设置时回退到 fallback 或系统偏好。
 */
export function detectDocumentThemePolarity(
  fallback?: ThemePolarity,
  rootElement?: Pick<Element, "getAttribute"> | null,
): ThemePolarity {
  const el = rootElement ?? (typeof document !== "undefined" ? document.documentElement : null);
  const attr = el?.getAttribute?.("data-theme")?.trim().toLowerCase();
  if (attr === "dark" || attr === "light") return attr;
  if (fallback) return fallback;
  if (typeof window !== "undefined" && typeof window.matchMedia === "function") {
    return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
  }
  return "light";
}

export function serializeThemeKey(theme: unknown): string {
  return JSON.stringify(theme);
}

export interface RootThemeObserverOptions {
  root?: Node | null;
  MutationObserverCtor?: typeof MutationObserver;
  scheduleFrame?: (callback: () => void) => number;
  cancelFrame?: (id: number) => void;
}

/**
 * 监听 `document.documentElement` 的 `data-theme` 与 `style` 变更，并通过 rAF 防抖合批触发回调。
 * 返回幂等的清理函数，调用后立即取消挂起帧并 disconnect observer。
 */
export function observeRootThemeChanges(
  onChange: () => void,
  options?: RootThemeObserverOptions,
): () => void {
  const target = options?.root ?? (typeof document !== "undefined" ? document.documentElement : null);
  const ObserverCtor =
    options?.MutationObserverCtor ?? (typeof MutationObserver !== "undefined" ? MutationObserver : undefined);

  if (!target || !ObserverCtor) {
    return () => {};
  }

  const scheduleFrame =
    options?.scheduleFrame ??
    (typeof requestAnimationFrame === "function"
      ? (cb: () => void) => requestAnimationFrame(cb)
      : (cb: () => void) => Number(setTimeout(cb, 0)));
  const cancelFrame =
    options?.cancelFrame ??
    (typeof cancelAnimationFrame === "function"
      ? (id: number) => cancelAnimationFrame(id)
      : (id: number) => clearTimeout(id));

  let rafId: number | null = null;
  let disconnected = false;

  const observer = new ObserverCtor(() => {
    if (disconnected || rafId !== null) return;
    rafId = scheduleFrame(() => {
      rafId = null;
      if (!disconnected) {
        onChange();
      }
    });
  });

  observer.observe(target, {
    attributes: true,
    attributeFilter: ["data-theme", "style"],
  });

  return () => {
    if (disconnected) return;
    disconnected = true;
    if (rafId !== null) {
      cancelFrame(rafId);
      rafId = null;
    }
    observer.disconnect();
  };
}
