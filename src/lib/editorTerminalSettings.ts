export type TerminalCursorStyle = "block" | "underline" | "bar";

export type CodeFontSettings = {
  codeFontFamily: string;
  codeFontSize: number;
  codeLineHeight: number;
  codeFontLigatures: boolean;
};

export type TerminalSettings = {
  terminalFontFamily: string;
  terminalFontSize: number;
  terminalLineHeight: number;
  terminalCursorStyle: TerminalCursorStyle;
  terminalCursorBlink: boolean;
  terminalScrollback: number;
};

export type EditorTerminalSettings = CodeFontSettings & TerminalSettings;

export type TerminalSettingsInput = Omit<Partial<TerminalSettings>, "terminalCursorStyle"> & {
  terminalCursorStyle?: TerminalCursorStyle | string;
};

export type EditorTerminalSettingsInput = Partial<CodeFontSettings> & TerminalSettingsInput;

export type MonacoTypographyOptions = {
  fontFamily: string;
  fontSize: number;
  lineHeight: number;
  fontLigatures: boolean;
};

export type XTermRuntimeOptions = {
  fontFamily: string;
  fontSize: number;
  lineHeight: number;
  cursorStyle: TerminalCursorStyle;
  cursorBlink: boolean;
  scrollback: number;
};

export const CODE_FONT_SIZE_MIN = 10;
export const CODE_FONT_SIZE_MAX = 24;
export const DEFAULT_CODE_FONT_SIZE = 13;

export const CODE_LINE_HEIGHT_MIN = 1.1;
export const CODE_LINE_HEIGHT_MAX = 2.2;
export const DEFAULT_CODE_LINE_HEIGHT = 1.5;

export const DEFAULT_CODE_FONT_LIGATURES = false;

export const TERMINAL_FONT_SIZE_MIN = 10;
export const TERMINAL_FONT_SIZE_MAX = 24;
export const DEFAULT_TERMINAL_FONT_SIZE = 12.5;

export const TERMINAL_LINE_HEIGHT_MIN = 1.0;
export const TERMINAL_LINE_HEIGHT_MAX = 2.2;
export const DEFAULT_TERMINAL_LINE_HEIGHT = 1.38;

export const DEFAULT_TERMINAL_CURSOR_STYLE: TerminalCursorStyle = "block";
export const DEFAULT_TERMINAL_CURSOR_BLINK = true;

export const TERMINAL_SCROLLBACK_MIN = 500;
export const TERMINAL_SCROLLBACK_MAX = 50_000;
export const DEFAULT_TERMINAL_SCROLLBACK = 5000;

export const MAX_FONT_FAMILY_LENGTH = 256;

export const DEFAULT_CODE_FONT_SETTINGS: CodeFontSettings = {
  codeFontFamily: "",
  codeFontSize: DEFAULT_CODE_FONT_SIZE,
  codeLineHeight: DEFAULT_CODE_LINE_HEIGHT,
  codeFontLigatures: DEFAULT_CODE_FONT_LIGATURES,
};

export const DEFAULT_TERMINAL_SETTINGS: TerminalSettings = {
  terminalFontFamily: "",
  terminalFontSize: DEFAULT_TERMINAL_FONT_SIZE,
  terminalLineHeight: DEFAULT_TERMINAL_LINE_HEIGHT,
  terminalCursorStyle: DEFAULT_TERMINAL_CURSOR_STYLE,
  terminalCursorBlink: DEFAULT_TERMINAL_CURSOR_BLINK,
  terminalScrollback: DEFAULT_TERMINAL_SCROLLBACK,
};

export const DEFAULT_EDITOR_TERMINAL_SETTINGS: EditorTerminalSettings = {
  ...DEFAULT_CODE_FONT_SETTINGS,
  ...DEFAULT_TERMINAL_SETTINGS,
};

export const DEFAULT_MONO_FONT_LIST: readonly string[] = [
  "JetBrains Mono",
  "Fira Code",
  "ui-monospace",
  "SFMono-Regular",
  "Menlo",
  "Monaco",
  "Consolas",
  "Liberation Mono",
  "monospace",
];

const CSS_GENERIC_FAMILIES: ReadonlySet<string> = new Set([
  "serif",
  "sans-serif",
  "monospace",
  "cursive",
  "fantasy",
  "system-ui",
  "ui-serif",
  "ui-sans-serif",
  "ui-monospace",
  "ui-rounded",
  "emoji",
  "math",
  "fangsong",
]);

const CSS_RESERVED_FONT_KEYWORDS: ReadonlySet<string> = new Set([
  "inherit",
  "initial",
  "unset",
  "revert",
  "revert-layer",
  "default",
]);

const VALID_CURSOR_STYLES: ReadonlySet<string> = new Set(["block", "underline", "bar"]);

const UNSAFE_FONT_CHARS_RE = /[;{}<>\\]|[\r\n\u0000-\u001f\u007f]/g;
const SAFE_UNQUOTED_IDENT_RE = /^[a-zA-Z_][a-zA-Z0-9_-]*$/;

function clampAndRound(
  raw: unknown,
  fallback: number,
  min: number,
  max: number,
  decimals: number,
): number {
  const num = typeof raw === "number" ? raw : typeof raw === "string" && raw.trim() !== "" ? Number(raw) : NaN;
  if (!Number.isFinite(num)) return fallback;
  const clamped = Math.min(max, Math.max(min, num));
  const factor = 10 ** decimals;
  return Math.round(clamped * factor) / factor;
}

export function sanitizeFontFamilyInput(raw: unknown): string {
  if (typeof raw !== "string") return "";
  const cleaned = raw
    .replace(UNSAFE_FONT_CHARS_RE, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return "";
  return cleaned.length > MAX_FONT_FAMILY_LENGTH
    ? cleaned.slice(0, MAX_FONT_FAMILY_LENGTH).trim()
    : cleaned;
}

/**
 * Quote-aware comma parser for user-entered CSS font-family lists.
 * Handles unquoted multi-word names (`MesloLGS NF`), single/double quoted names,
 * and strips unsafe characters.
 */
export function parseFontFamilyList(raw: unknown): string[] {
  const sanitized = sanitizeFontFamilyInput(raw);
  if (!sanitized) return [];

  const parts: string[] = [];
  let current = "";
  let quote: '"' | "'" | null = null;

  for (let i = 0; i < sanitized.length; i++) {
    const ch = sanitized[i];
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === ",") {
      parts.push(current);
      current = "";
      continue;
    }
    current += ch;
  }
  parts.push(current);

  const out: string[] = [];
  for (const part of parts) {
    const name = part.replace(/["']/g, "").replace(/\s+/g, " ").trim();
    if (!name) continue;
    out.push(name);
  }
  return out;
}

/**
 * Formats a single font family name into a valid CSS font-family token.
 * Generic CSS keywords remain unquoted; multi-word or special names are double-quoted.
 */
export function formatCssFontToken(family: string): string {
  const cleaned = family
    .replace(UNSAFE_FONT_CHARS_RE, "")
    .replace(/["']/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return "";
  const lower = cleaned.toLowerCase();
  if (CSS_GENERIC_FAMILIES.has(lower)) {
    return lower;
  }
  if (CSS_RESERVED_FONT_KEYWORDS.has(lower)) {
    return `"${cleaned}"`;
  }
  if (SAFE_UNQUOTED_IDENT_RE.test(cleaned) && !cleaned.startsWith("--")) {
    return cleaned;
  }
  return `"${cleaned}"`;
}

/**
 * Builds a deduplicated CSS font-family stack from user-specified primary/secondary
 * font lists followed by the default monospace fallback chain.
 * User fonts (e.g. Nerd Fonts) always precede `ui-monospace` and system fallbacks.
 */
export function buildFontStack(
  primary?: string,
  secondary?: string,
  fallback: readonly string[] = DEFAULT_MONO_FONT_LIST,
): string {
  const primaryList = parseFontFamilyList(primary);
  const secondaryList = parseFontFamilyList(secondary);

  // If the user explicitly entered ONLY generic `monospace`, respect it directly.
  if (
    primaryList.length === 1 &&
    primaryList[0].toLowerCase() === "monospace" &&
    secondaryList.length === 0
  ) {
    return "monospace";
  }

  const seen = new Set<string>();
  const ordered: string[] = [];
  let sawTrailingMonospace = false;

  const pushEntry = (rawName: string, deferMonospace: boolean) => {
    const token = formatCssFontToken(rawName);
    if (!token) return;
    const key = token.replace(/^"|"$/g, "").toLowerCase();
    if (deferMonospace && key === "monospace") {
      sawTrailingMonospace = true;
      return;
    }
    if (seen.has(key)) return;
    seen.add(key);
    ordered.push(token);
  };

  for (const item of primaryList) pushEntry(item, true);
  for (const item of secondaryList) pushEntry(item, true);
  for (const item of fallback) pushEntry(item, true);

  if (sawTrailingMonospace || !seen.has("monospace")) {
    ordered.push("monospace");
  }

  return ordered.join(", ");
}

export function buildCodeFontFamily(codeFontFamily?: string): string {
  return buildFontStack(codeFontFamily, undefined, DEFAULT_MONO_FONT_LIST);
}

/**
 * Builds the effective terminal font stack:
 * 1. `terminalFontFamily` entries first (e.g. Nerd Fonts ahead of `ui-monospace`)
 * 2. `codeFontFamily` entries as secondary fallback (when terminal font is empty or lacks glyphs)
 * 3. Default monospace fallback chain
 */
export function buildTerminalFontFamily(
  terminalFontFamily?: string,
  codeFontFamily?: string,
): string {
  return buildFontStack(terminalFontFamily, codeFontFamily, DEFAULT_MONO_FONT_LIST);
}

export function normalizeTerminalCursorStyle(raw: unknown): TerminalCursorStyle {
  if (typeof raw === "string") {
    const normalized = raw.trim().toLowerCase();
    if (VALID_CURSOR_STYLES.has(normalized)) {
      return normalized as TerminalCursorStyle;
    }
  }
  return DEFAULT_TERMINAL_CURSOR_STYLE;
}

export function normalizeCodeFontSettings(
  raw?: Partial<CodeFontSettings> | null,
): CodeFontSettings {
  return {
    codeFontFamily: sanitizeFontFamilyInput(raw?.codeFontFamily),
    codeFontSize: clampAndRound(
      raw?.codeFontSize,
      DEFAULT_CODE_FONT_SIZE,
      CODE_FONT_SIZE_MIN,
      CODE_FONT_SIZE_MAX,
      1,
    ),
    codeLineHeight: clampAndRound(
      raw?.codeLineHeight,
      DEFAULT_CODE_LINE_HEIGHT,
      CODE_LINE_HEIGHT_MIN,
      CODE_LINE_HEIGHT_MAX,
      2,
    ),
    codeFontLigatures:
      typeof raw?.codeFontLigatures === "boolean"
        ? raw.codeFontLigatures
        : DEFAULT_CODE_FONT_LIGATURES,
  };
}

export function normalizeTerminalSettings(
  raw?: TerminalSettingsInput | null,
): TerminalSettings {
  return {
    terminalFontFamily: sanitizeFontFamilyInput(raw?.terminalFontFamily),
    terminalFontSize: clampAndRound(
      raw?.terminalFontSize,
      DEFAULT_TERMINAL_FONT_SIZE,
      TERMINAL_FONT_SIZE_MIN,
      TERMINAL_FONT_SIZE_MAX,
      1,
    ),
    terminalLineHeight: clampAndRound(
      raw?.terminalLineHeight,
      DEFAULT_TERMINAL_LINE_HEIGHT,
      TERMINAL_LINE_HEIGHT_MIN,
      TERMINAL_LINE_HEIGHT_MAX,
      2,
    ),
    terminalCursorStyle: normalizeTerminalCursorStyle(raw?.terminalCursorStyle),
    terminalCursorBlink:
      typeof raw?.terminalCursorBlink === "boolean"
        ? raw.terminalCursorBlink
        : DEFAULT_TERMINAL_CURSOR_BLINK,
    terminalScrollback: Math.round(
      clampAndRound(
        raw?.terminalScrollback,
        DEFAULT_TERMINAL_SCROLLBACK,
        TERMINAL_SCROLLBACK_MIN,
        TERMINAL_SCROLLBACK_MAX,
        0,
      ),
    ),
  };
}

export function normalizeEditorTerminalSettings(
  raw?: EditorTerminalSettingsInput | null,
): EditorTerminalSettings {
  return {
    ...normalizeCodeFontSettings(raw),
    ...normalizeTerminalSettings(raw),
  };
}

/**
 * Produces CSS custom property overrides for `:root`.
 * Any field equal to `DEFAULT_CODE_FONT_SETTINGS` emits `null` so the stock
 * stylesheet (`tokens.css`) or any active theme plugin stays fully composable.
 */
export function buildCodeCssTokens(
  raw?: Partial<CodeFontSettings> | null,
): Record<string, string | null> {
  const cfg = normalizeCodeFontSettings(raw);
  const hasCustomFamily = parseFontFamilyList(cfg.codeFontFamily).length > 0;
  return {
    "--font-mono": hasCustomFamily ? buildCodeFontFamily(cfg.codeFontFamily) : null,
    "--code-font-size":
      cfg.codeFontSize !== DEFAULT_CODE_FONT_SIZE ? `${cfg.codeFontSize}px` : null,
    "--code-line-height":
      cfg.codeLineHeight !== DEFAULT_CODE_LINE_HEIGHT ? `${cfg.codeLineHeight}` : null,
    "--code-ligatures":
      cfg.codeFontLigatures !== DEFAULT_CODE_FONT_LIGATURES
        ? cfg.codeFontLigatures
          ? "normal"
          : "none"
        : null,
  };
}

/**
 * Produces Monaco Editor / DiffEditor typography options.
 * Uses integer pixel `lineHeight` (`Math.round(fontSize * codeLineHeight)`) for
 * consistent rendering across Monaco versions.
 */
export function buildMonacoEditorOptions(
  raw?: Partial<CodeFontSettings> | null,
): MonacoTypographyOptions {
  const cfg = normalizeCodeFontSettings(raw);
  return {
    fontFamily: buildCodeFontFamily(cfg.codeFontFamily),
    fontSize: cfg.codeFontSize,
    lineHeight: Math.max(12, Math.round(cfg.codeFontSize * cfg.codeLineHeight)),
    fontLigatures: cfg.codeFontLigatures,
  };
}

/**
 * Produces runtime options for `@xterm/xterm`.
 */
export function buildXTermOptions(
  raw?: EditorTerminalSettingsInput | null,
): XTermRuntimeOptions {
  const cfg = normalizeEditorTerminalSettings(raw);
  return {
    fontFamily: buildTerminalFontFamily(cfg.terminalFontFamily, cfg.codeFontFamily),
    fontSize: cfg.terminalFontSize,
    lineHeight: cfg.terminalLineHeight,
    cursorStyle: cfg.terminalCursorStyle,
    cursorBlink: cfg.terminalCursorBlink,
    scrollback: cfg.terminalScrollback,
  };
}

export function isDefaultCodeFontSettings(raw?: Partial<CodeFontSettings> | null): boolean {
  const cfg = normalizeCodeFontSettings(raw);
  return (
    cfg.codeFontFamily === DEFAULT_CODE_FONT_SETTINGS.codeFontFamily &&
    cfg.codeFontSize === DEFAULT_CODE_FONT_SETTINGS.codeFontSize &&
    cfg.codeLineHeight === DEFAULT_CODE_FONT_SETTINGS.codeLineHeight &&
    cfg.codeFontLigatures === DEFAULT_CODE_FONT_SETTINGS.codeFontLigatures
  );
}

export function isDefaultTerminalSettings(raw?: TerminalSettingsInput | null): boolean {
  const cfg = normalizeTerminalSettings(raw);
  return (
    cfg.terminalFontFamily === DEFAULT_TERMINAL_SETTINGS.terminalFontFamily &&
    cfg.terminalFontSize === DEFAULT_TERMINAL_SETTINGS.terminalFontSize &&
    cfg.terminalLineHeight === DEFAULT_TERMINAL_SETTINGS.terminalLineHeight &&
    cfg.terminalCursorStyle === DEFAULT_TERMINAL_SETTINGS.terminalCursorStyle &&
    cfg.terminalCursorBlink === DEFAULT_TERMINAL_SETTINGS.terminalCursorBlink &&
    cfg.terminalScrollback === DEFAULT_TERMINAL_SETTINGS.terminalScrollback
  );
}
