export type HostPlatform = "macos" | "windows" | "linux";

export const CURRENT_KEYBINDINGS_VERSION = 2;

export type HotkeyEventLike = Pick<
  KeyboardEvent,
  "key" | "ctrlKey" | "metaKey" | "shiftKey" | "altKey"
> & {
  code?: string;
  getModifierState?: (keyArg: string) => boolean;
};

export type ParsedShortcut = {
  ctrl: boolean;
  alt: boolean;
  shift: boolean;
  meta: boolean;
  key: string;
};

type NavigatorLike = {
  platform?: string;
  userAgent?: string;
  userAgentData?: { platform?: string };
};

const MODIFIER_ONLY_KEYS = new Set([
  "control",
  "ctrl",
  "shift",
  "alt",
  "altgraph",
  "meta",
  "os",
  "super",
  "hyper",
]);

const CODE_TO_KEY: Record<string, string> = {
  Comma: ",",
  Period: ".",
  Slash: "/",
  Backquote: "`",
  Minus: "-",
  Equal: "=",
  BracketLeft: "[",
  BracketRight: "]",
  Backslash: "\\",
  Semicolon: ";",
  Quote: "'",
  Space: "Space",
};

const FUNCTION_KEY_RE = /^F(?:[1-9]|1\d|2[0-4])$/;

export function detectHostPlatform(nav?: NavigatorLike | null): HostPlatform {
  const source = nav ?? (typeof navigator !== "undefined" ? (navigator as NavigatorLike) : undefined);
  const candidates = [
    source?.userAgentData?.platform,
    source?.platform,
    source?.userAgent,
  ];
  for (const candidate of candidates) {
    if (!candidate) continue;
    if (/mac|darwin|iphone|ipad|ipod/i.test(candidate)) return "macos";
    if (/win/i.test(candidate)) return "windows";
    if (/linux|x11|cros/i.test(candidate)) return "linux";
  }
  return "linux";
}

function isAltGraphEvent(event: HotkeyEventLike): boolean {
  try {
    if (typeof event.getModifierState === "function" && event.getModifierState("AltGraph")) {
      return true;
    }
  } catch {
    // Ignore synthetic event stubs whose getModifierState throws
  }
  return event.key === "AltGraph";
}

function keyFromPhysicalCode(code?: string): string | null {
  if (!code) return null;
  if (code.startsWith("Key") && code.length === 4) {
    return code[3].toUpperCase();
  }
  if (code.startsWith("Digit") && code.length === 6) {
    return code[5];
  }
  if (code in CODE_TO_KEY) {
    return CODE_TO_KEY[code];
  }
  if (FUNCTION_KEY_RE.test(code)) {
    return code;
  }
  return null;
}

function normalizeKeyToken(raw: string): string | null {
  if (raw === " ") return "Space";
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const lower = trimmed.toLowerCase();
  if (MODIFIER_ONLY_KEYS.has(lower)) return null;

  switch (lower) {
    case "space":
    case "spacebar":
      return "Space";
    case "enter":
    case "return":
    case "↵":
    case "↩":
      return "Enter";
    case "esc":
    case "escape":
    case "⎋":
      return "Escape";
    case "tab":
    case "⇥":
      return "Tab";
    case "backspace":
    case "⌫":
      return "Backspace";
    case "delete":
    case "del":
    case "⌦":
      return "Delete";
    case "arrowup":
    case "up":
    case "↑":
      return "ArrowUp";
    case "arrowdown":
    case "down":
    case "↓":
      return "ArrowDown";
    case "arrowleft":
    case "left":
    case "←":
      return "ArrowLeft";
    case "arrowright":
    case "right":
    case "→":
      return "ArrowRight";
    default:
      break;
  }

  if (/^f(?:[1-9]|1\d|2[0-4])$/.test(lower)) {
    return lower.toUpperCase();
  }
  if (trimmed.length === 1) {
    return trimmed.toUpperCase();
  }
  return trimmed;
}

function extractEventKey(event: HotkeyEventLike): string | null {
  const raw = event.key;
  if (!raw) return null;
  if (MODIFIER_ONLY_KEYS.has(raw.toLowerCase())) return null;

  // On macOS, Option/Alt transforms letters into dead keys or non-ASCII diacritic glyphs (e.g. Option+F -> "ƒ");
  // non-Latin/Chinese IME punctuation can also produce non-ASCII characters (e.g. "，" for Comma, "·" for Backquote).
  // Avoid overriding normal ASCII keys on Alt so non-QWERTY layouts (AZERTY/QWERTZ/Dvorak), Alt+Shift symbols,
  // and European AltGr combinations do not get mis-mapped to unrelated US physical keys.
  const isNonAsciiPrintable = raw.length === 1 && raw.charCodeAt(0) > 0x7e;
  if (raw === "Dead" || raw === "Unidentified" || isNonAsciiPrintable) {
    const physical = keyFromPhysicalCode(event.code);
    if (physical) return physical;
  }

  return normalizeKeyToken(raw);
}

function splitComboTokens(combo: string): string[] {
  const trimmed = combo.trim();
  if (!trimmed) return [];

  const tokens: string[] = [];
  let current = "";
  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i];
    if (ch === "+") {
      if (current.trim()) {
        tokens.push(current.trim());
        current = "";
      } else if (i === trimmed.length - 1 || trimmed[i + 1] === "+") {
        tokens.push("+");
      }
    } else {
      current += ch;
    }
  }
  if (current.trim()) {
    tokens.push(current.trim());
  }
  return tokens;
}

export function parseShortcutCombo(
  combo: string,
  platform: HostPlatform = detectHostPlatform(),
): ParsedShortcut | null {
  const tokens = splitComboTokens(combo);
  if (tokens.length === 0) return null;

  let ctrl = false;
  let alt = false;
  let shift = false;
  let meta = false;
  let key: string | null = null;

  for (let i = 0; i < tokens.length; i += 1) {
    if (key !== null) return null;
    const token = tokens[i];
    const lower = token.toLowerCase();

    if (lower === "mod" || lower === "cmdorctrl" || lower === "primary") {
      if (platform === "macos") {
        meta = true;
      } else {
        ctrl = true;
      }
      continue;
    }
    if (lower === "ctrl" || lower === "control" || token === "⌃") {
      ctrl = true;
      continue;
    }
    if (
      lower === "meta" ||
      lower === "cmd" ||
      lower === "command" ||
      lower === "win" ||
      lower === "super" ||
      token === "⌘"
    ) {
      meta = true;
      continue;
    }
    if (lower === "alt" || lower === "option" || lower === "opt" || token === "⌥") {
      alt = true;
      continue;
    }
    if (lower === "shift" || token === "⇧") {
      shift = true;
      continue;
    }

    const normalized = normalizeKeyToken(token);
    if (!normalized) return null;
    key = normalized;
  }

  if (!key) return null;
  return { ctrl, alt, shift, meta, key };
}

export function isUnmodifiedFunctionShortcut(
  combo: string,
  platform: HostPlatform = detectHostPlatform(),
): boolean {
  const parsed = parseShortcutCombo(combo, platform);
  if (!parsed) return false;
  return !parsed.ctrl && !parsed.alt && !parsed.meta && FUNCTION_KEY_RE.test(parsed.key);
}

const TERMINAL_CONTROL_KEY_RE = /^(?:[A-Z]|\[|\\|\]|\^|_|@)$/;

/**
 * Returns true when `combo` resolves to a plain Ctrl+<control-char> sequence
 * (such as Ctrl+C / Ctrl+D / Ctrl+K / Ctrl+N / Ctrl+P / Ctrl+R / Ctrl+W)
 * that terminal shells and TUIs rely on directly. Explicitly excludes Ctrl+`
 * so the terminal toggle shortcut continues working from inside xterm.
 */
export function isTerminalControlShortcut(
  combo: string,
  platform: HostPlatform = detectHostPlatform(),
): boolean {
  const parsed = parseShortcutCombo(combo, platform);
  if (!parsed) return false;
  return (
    parsed.ctrl &&
    !parsed.alt &&
    !parsed.shift &&
    !parsed.meta &&
    TERMINAL_CONTROL_KEY_RE.test(parsed.key)
  );
}

const BROWSER_PAGE_PRIMARY_KEYS = new Set(["F", "P", "R", "A", "C", "V", "X", "Z", "Y", "L", "T"]);

export function isBrowserPageShortcut(
  combo: string,
  platform: HostPlatform = detectHostPlatform(),
): boolean {
  const parsed = parseShortcutCombo(combo, platform);
  if (!parsed) return false;
  const primary = platform === "macos" ? parsed.meta && !parsed.ctrl : parsed.ctrl && !parsed.meta;
  if (primary && !parsed.alt && BROWSER_PAGE_PRIMARY_KEYS.has(parsed.key.toUpperCase())) {
    if (!parsed.shift) return true;
    const upper = parsed.key.toUpperCase();
    return upper === "R" || upper === "Z";
  }
  return false;
}

export type ShortcutTargetContext = {
  inMonaco?: boolean;
  inTerminal?: boolean;
  inBrowser?: boolean;
  defaultPrevented?: boolean;
};

export function shouldBypassGlobalShortcut(
  combo: string,
  ctx: ShortcutTargetContext,
  platform: HostPlatform = detectHostPlatform(),
): boolean {
  if (
    isUnmodifiedFunctionShortcut(combo, platform) &&
    (ctx.defaultPrevented || ctx.inMonaco || ctx.inTerminal || ctx.inBrowser)
  ) {
    return true;
  }
  if (ctx.inTerminal && isTerminalControlShortcut(combo, platform)) {
    return true;
  }
  if (ctx.inBrowser && isBrowserPageShortcut(combo, platform)) {
    return true;
  }
  return false;
}

export function shouldCloseTabOnShortcut(
  event: HotkeyEventLike,
  ctx: { inTerminal?: boolean; inBrowser?: boolean },
  platform: HostPlatform = detectHostPlatform(),
): boolean {
  if (!matchesShortcutCombo(event, "Mod+W", platform)) return false;
  if (ctx.inTerminal && isTerminalControlShortcut("Mod+W", platform)) {
    return false;
  }
  return true;
}

export function migrateLegacyCustomKeybindings(
  bindings?: Record<string, string> | null,
  version = 0,
  platform: HostPlatform = detectHostPlatform(),
): Record<string, string> {
  const source = bindings ?? {};
  const next: Record<string, string> = {};
  const shouldMigrateMacLegacy =
    platform === "macos" && version < CURRENT_KEYBINDINGS_VERSION;

  for (const [actionId, rawCombo] of Object.entries(source)) {
    if (typeof rawCombo !== "string") continue;
    const trimmed = rawCombo.trim();
    if (!trimmed) continue;
    if (!shouldMigrateMacLegacy) {
      next[actionId] = trimmed;
      continue;
    }

    const tokens = splitComboTokens(trimmed);
    const hasExplicitPlatformMod = tokens.some((tok) => {
      const low = tok.toLowerCase();
      return (
        low === "mod" ||
        low === "cmdorctrl" ||
        low === "primary" ||
        low === "meta" ||
        low === "cmd" ||
        low === "command" ||
        low === "win" ||
        low === "super" ||
        tok === "⌘" ||
        tok === "⌃"
      );
    });
    const hasLegacyCtrl = tokens.some((tok) => {
      const low = tok.toLowerCase();
      return low === "ctrl" || low === "control";
    });

    if (!hasExplicitPlatformMod && hasLegacyCtrl && parseShortcutCombo(trimmed, "macos")) {
      const rewritten = tokens.map((tok) => {
        const low = tok.toLowerCase();
        return low === "ctrl" || low === "control" ? "Mod" : tok;
      });
      next[actionId] = rewritten.join("+");
    } else {
      next[actionId] = trimmed;
    }
  }
  return next;
}

export function formatKeyboardEventCombo(event: HotkeyEventLike): string | null {
  if (isAltGraphEvent(event)) return null;
  const key = extractEventKey(event);
  if (!key) return null;

  const isFunctionKey = FUNCTION_KEY_RE.test(key);
  if (!event.ctrlKey && !event.altKey && !event.metaKey && !isFunctionKey) {
    return null;
  }

  const parts: string[] = [];
  if (event.ctrlKey) parts.push("Ctrl");
  if (event.altKey) parts.push("Alt");
  if (event.shiftKey) parts.push("Shift");
  if (event.metaKey) parts.push("Meta");
  parts.push(key);
  return parts.join("+");
}

export function matchesShortcutCombo(
  event: HotkeyEventLike,
  combo: string,
  platform: HostPlatform = detectHostPlatform(),
): boolean {
  if (isAltGraphEvent(event)) return false;
  const parsed = parseShortcutCombo(combo, platform);
  if (!parsed) return false;
  if (
    event.ctrlKey !== parsed.ctrl ||
    event.altKey !== parsed.alt ||
    event.shiftKey !== parsed.shift ||
    event.metaKey !== parsed.meta
  ) {
    return false;
  }
  const actualKey = extractEventKey(event);
  if (!actualKey) return false;
  return actualKey.toLowerCase() === parsed.key.toLowerCase();
}

function formatKeyLabel(key: string, platform: HostPlatform): string {
  switch (key) {
    case "Escape":
      return "Esc";
    case "ArrowUp":
      return "↑";
    case "ArrowDown":
      return "↓";
    case "ArrowLeft":
      return "←";
    case "ArrowRight":
      return "→";
    case "Backspace":
      return platform === "macos" ? "⌫" : "Backspace";
    case "Delete":
      return platform === "macos" ? "⌦" : "Del";
    case "Tab":
      return platform === "macos" ? "⇥" : "Tab";
    default:
      return key;
  }
}

export function formatShortcutTokens(
  combo: string,
  platform: HostPlatform = detectHostPlatform(),
): string[] {
  const parsed = parseShortcutCombo(combo, platform);
  if (!parsed) {
    return combo.trim() ? [combo.trim()] : [];
  }

  const tokens: string[] = [];
  if (platform === "macos") {
    // Standard Apple HIG modifier order: Control -> Option -> Shift -> Command
    if (parsed.ctrl) tokens.push("⌃");
    if (parsed.alt) tokens.push("⌥");
    if (parsed.shift) tokens.push("⇧");
    if (parsed.meta) tokens.push("⌘");
  } else {
    if (parsed.ctrl) tokens.push("Ctrl");
    if (parsed.alt) tokens.push("Alt");
    if (parsed.shift) tokens.push("Shift");
    if (parsed.meta) tokens.push(platform === "windows" ? "Win" : "Super");
  }
  tokens.push(formatKeyLabel(parsed.key, platform));
  return tokens;
}

export function formatShortcutDisplay(
  combo: string,
  platform: HostPlatform = detectHostPlatform(),
): string {
  const tokens = formatShortcutTokens(combo, platform);
  if (tokens.length === 0) return "";
  return platform === "macos" ? tokens.join("") : tokens.join("+");
}

export function platformModifierHint(platform: HostPlatform = detectHostPlatform()): string {
  if (platform === "macos") return "⌘ / ⌃ / ⌥";
  if (platform === "windows") return "Ctrl / Alt / Win";
  return "Ctrl / Alt / Super";
}

export function matchesShortcutSearchQuery(
  combo: string,
  query: string,
  platform: HostPlatform = detectHostPlatform(),
): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;

  const display = formatShortcutDisplay(combo, platform).toLowerCase();
  if (display.includes(q)) return true;

  const parsed = parseShortcutCombo(combo, platform);
  if (!parsed) return combo.toLowerCase().includes(q);

  const normalizedQuery = q.replace(/\s*\+\s*/g, "+").replace(/\s+/g, "+");
  const tokens = splitComboTokens(normalizedQuery);
  if (tokens.length === 0) return false;

  let wantCtrl = false;
  let wantAlt = false;
  let wantShift = false;
  let wantMeta = false;
  let matchedModifierCount = 0;
  let wantKey: string | null = null;

  for (const token of tokens) {
    const lower = token.toLowerCase();
    if (lower === "mod" || lower === "cmdorctrl" || lower === "primary") {
      if (platform === "macos") {
        wantMeta = true;
      } else {
        wantCtrl = true;
      }
      matchedModifierCount += 1;
      continue;
    }
    if (lower === "ctrl" || lower === "control" || token === "⌃") {
      wantCtrl = true;
      matchedModifierCount += 1;
      continue;
    }
    if (
      lower === "meta" ||
      lower === "cmd" ||
      lower === "command" ||
      lower === "win" ||
      lower === "super" ||
      token === "⌘"
    ) {
      if (lower === "win" && platform !== "windows") return false;
      if (lower === "super" && platform !== "linux") return false;
      wantMeta = true;
      matchedModifierCount += 1;
      continue;
    }
    if (lower === "alt" || lower === "option" || lower === "opt" || token === "⌥") {
      wantAlt = true;
      matchedModifierCount += 1;
      continue;
    }
    if (lower === "shift" || token === "⇧") {
      wantShift = true;
      matchedModifierCount += 1;
      continue;
    }
    if (wantKey !== null) return false;
    const normalized = normalizeKeyToken(token);
    if (!normalized) return false;
    wantKey = normalized;
  }

  if (matchedModifierCount === 0) return false;
  if (wantCtrl && !parsed.ctrl) return false;
  if (wantAlt && !parsed.alt) return false;
  if (wantShift && !parsed.shift) return false;
  if (wantMeta && !parsed.meta) return false;
  if (wantKey !== null && parsed.key.toLowerCase() !== wantKey.toLowerCase()) return false;
  return true;
}
