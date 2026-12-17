export type HostPlatform = "macos" | "windows" | "linux";

export type HotkeyEventLike = Pick<
  KeyboardEvent,
  "key" | "ctrlKey" | "metaKey" | "shiftKey" | "altKey"
> & { code?: string };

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
  const hint = [
    source?.userAgentData?.platform,
    source?.platform,
    source?.userAgent,
  ]
    .filter(Boolean)
    .join(" ");
  if (/mac|darwin|iphone|ipad|ipod/i.test(hint)) return "macos";
  if (/win/i.test(hint)) return "windows";
  return "linux";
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

  // On macOS, Option/Alt transforms letters into dead keys or diacritic glyphs (e.g. Option+F -> "ƒ").
  const isNonAsciiPrintable = raw.length === 1 && raw.charCodeAt(0) > 0x7e;
  if (event.altKey || raw === "Dead" || isNonAsciiPrintable) {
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
    const token = tokens[i];
    const lower = token.toLowerCase();
    const isLast = i === tokens.length - 1;

    if (!isLast || key === null) {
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
    }

    const normalized = normalizeKeyToken(token);
    if (!normalized) return null;
    key = normalized;
  }

  if (!key) return null;
  return { ctrl, alt, shift, meta, key };
}

export function formatKeyboardEventCombo(event: HotkeyEventLike): string | null {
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
