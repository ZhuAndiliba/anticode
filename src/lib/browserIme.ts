import type { RemoteBox, RemotePoint, SizeLike } from "./browserCoords";
import type { HostPlatform } from "./hotkeys";

function isCompositionLike(
  event: { isComposing?: boolean; keyCode?: number },
  composing = false,
): boolean {
  return composing || Boolean(event.isComposing) || event.keyCode === 229;
}

function modifierMaskOf(event: {
  altKey?: boolean;
  ctrlKey?: boolean;
  metaKey?: boolean;
  shiftKey?: boolean;
}): number {
  let mask = 0;
  if (event.altKey) mask |= 1;
  if (event.ctrlKey) mask |= 2;
  if (event.metaKey) mask |= 4;
  if (event.shiftKey) mask |= 8;
  return mask;
}

export type BrowserSemanticCommand =
  | "copy"
  | "cut"
  | "paste"
  | "selectAll"
  | "undo"
  | "redo";

export type BrowserShortcutAction =
  | { kind: "clipboard"; command: "copy" | "cut" | "paste" }
  | { kind: "semanticKey"; command: "selectAll" | "undo" | "redo" }
  | {
      kind: "browserAction";
      action: "reload" | "hardReload" | "back" | "forward" | "newTab" | "focusAddressBar";
    }
  | { kind: "hostShortcut" }
  | { kind: "passthrough" };

export type BrowserKeyEventLike = {
  key: string;
  code?: string;
  keyCode?: number;
  isComposing?: boolean;
  ctrlKey: boolean;
  metaKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
  repeat?: boolean;
};

export type BrowserDispatchedKeyPayload = {
  eventType: "keyDown" | "keyUp";
  key: string;
  code: string;
  windowsVirtualKeyCode: number;
  modifiers: number;
  text?: string;
  semanticCommand?: BrowserSemanticCommand;
};

export const POST_COMPOSITION_ENTER_GUARD_MS = 35;

const SPECIAL_KEY_CODES: Record<string, number> = {
  Backspace: 8,
  Tab: 9,
  Enter: 13,
  Escape: 27,
  Space: 32,
  " ": 32,
  PageUp: 33,
  PageDown: 34,
  End: 35,
  Home: 36,
  ArrowLeft: 37,
  ArrowUp: 38,
  ArrowRight: 39,
  ArrowDown: 40,
  Insert: 45,
  Delete: 46,
  F1: 112,
  F2: 113,
  F3: 114,
  F4: 115,
  F5: 116,
  F6: 117,
  F7: 118,
  F8: 119,
  F9: 120,
  F10: 121,
  F11: 122,
  F12: 123,
};

const MODIFIER_ONLY_KEYS = new Set([
  "Shift",
  "Control",
  "Alt",
  "Meta",
  "AltGraph",
  "CapsLock",
  "NumLock",
  "ScrollLock",
  "OS",
]);

export function resolveVirtualKeyCode(key: string, keyCode?: number): number {
  if (typeof keyCode === "number" && Number.isFinite(keyCode) && keyCode > 0) {
    return keyCode;
  }
  if (key in SPECIAL_KEY_CODES) {
    return SPECIAL_KEY_CODES[key];
  }
  if (key.length === 1) {
    const upper = key.toUpperCase().charCodeAt(0);
    if ((upper >= 65 && upper <= 90) || (upper >= 48 && upper <= 57)) {
      return upper;
    }
  }
  return 0;
}

export function isAsciiPrintableKey(key: string): boolean {
  if (key.length !== 1) return false;
  const code = key.charCodeAt(0);
  return code >= 0x20 && code <= 0x7e;
}

export function computeImeAnchorCssPos(
  caretRect: RemoteBox | null | undefined,
  lastClickPos: RemotePoint | null | undefined,
  canvasCssSize: SizeLike,
): RemotePoint {
  const maxX = Math.max(0, Math.floor(canvasCssSize.width) - 4);
  const maxY = Math.max(0, Math.floor(canvasCssSize.height) - 24);
  const clampX = (v: number) => Math.min(maxX, Math.max(0, Math.round(v)));
  const clampY = (v: number) => Math.min(maxY, Math.max(0, Math.round(v)));

  if (caretRect && Number.isFinite(caretRect.x) && Number.isFinite(caretRect.y)) {
    return {
      x: clampX(caretRect.x),
      y: clampY(caretRect.y + Math.max(0, caretRect.height)),
    };
  }
  if (lastClickPos && Number.isFinite(lastClickPos.x) && Number.isFinite(lastClickPos.y)) {
    return {
      x: clampX(lastClickPos.x),
      y: clampY(lastClickPos.y),
    };
  }
  return {
    x: clampX(16),
    y: clampY(16),
  };
}

export function resolveBrowserShortcutAction(
  event: BrowserKeyEventLike,
  platform: HostPlatform,
): BrowserShortcutAction {
  const primary = platform === "macos" ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
  const keyLower = event.key.length === 1 ? event.key.toLowerCase() : event.key;

  // Host-owned workspace shortcuts that should stay handled by AntiCode
  if (event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey && (event.key === "`" || event.code === "Backquote")) {
    return { kind: "hostShortcut" };
  }
  if (primary && !event.altKey && !event.shiftKey && (keyLower === "," || keyLower === "w" || keyLower === "k")) {
    return { kind: "hostShortcut" };
  }

  // Cross-OS semantic clipboard & editing commands
  if (primary && !event.altKey && !event.shiftKey) {
    if (keyLower === "c") return { kind: "clipboard", command: "copy" };
    if (keyLower === "x") return { kind: "clipboard", command: "cut" };
    if (keyLower === "v") return { kind: "clipboard", command: "paste" };
    if (keyLower === "a") return { kind: "semanticKey", command: "selectAll" };
    if (keyLower === "z") return { kind: "semanticKey", command: "undo" };
    if (keyLower === "y" && platform !== "macos") return { kind: "semanticKey", command: "redo" };
    if (keyLower === "r") return { kind: "browserAction", action: "reload" };
    if (keyLower === "l") return { kind: "browserAction", action: "focusAddressBar" };
    if (keyLower === "t") return { kind: "browserAction", action: "newTab" };
    if (platform === "macos" && keyLower === "[") return { kind: "browserAction", action: "back" };
    if (platform === "macos" && keyLower === "]") return { kind: "browserAction", action: "forward" };
  }

  if (primary && !event.altKey && event.shiftKey) {
    if (keyLower === "z") return { kind: "semanticKey", command: "redo" };
    if (keyLower === "r") return { kind: "browserAction", action: "hardReload" };
  }

  if (!event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey && event.key === "F5") {
    return { kind: "browserAction", action: "reload" };
  }
  if (!event.ctrlKey && !event.metaKey && event.altKey && !event.shiftKey) {
    if (event.key === "ArrowLeft") return { kind: "browserAction", action: "back" };
    if (event.key === "ArrowRight") return { kind: "browserAction", action: "forward" };
  }

  return { kind: "passthrough" };
}

export type BrowserImeControllerDeps = {
  platform: HostPlatform;
  now?: () => number;
  onInsertText: (text: string) => void;
  onDispatchKey: (payload: BrowserDispatchedKeyPayload) => void;
  onClipboardCommand: (command: "copy" | "cut") => void;
  onBrowserAction?: (
    action: "reload" | "hardReload" | "back" | "forward" | "newTab" | "focusAddressBar",
  ) => void;
  onCompositionStateChange?: (state: { composing: boolean; text: string }) => void;
};

export function createBrowserImeController(deps: BrowserImeControllerDeps) {
  const now = deps.now ?? (() => Date.now());
  let composing = false;
  let compositionEndAt = -Infinity;
  let lastKeyDownHandledAsciiAt = -Infinity;
  let lastKeyDownHandledChar = "";

  function handleCompositionStart(): void {
    composing = true;
    deps.onCompositionStateChange?.({ composing: true, text: "" });
  }

  function handleCompositionUpdate(data: string): void {
    composing = true;
    deps.onCompositionStateChange?.({ composing: true, text: data });
  }

  function handleCompositionEnd(data: string, fallbackValue = ""): string {
    composing = false;
    compositionEndAt = now();
    deps.onCompositionStateChange?.({ composing: false, text: "" });
    const committed = data || fallbackValue;
    if (committed.length > 0) {
      deps.onInsertText(committed);
    }
    return committed;
  }

  function handleKeyDown(event: BrowserKeyEventLike): {
    preventDefault: boolean;
    stopPropagation: boolean;
  } {
    if (
      isCompositionLike(
        { isComposing: Boolean(event.isComposing), keyCode: event.keyCode ?? 0 },
        composing,
      )
    ) {
      return { preventDefault: false, stopPropagation: true };
    }

    // Guard against macOS WKWebView phantom Enter firing immediately after compositionend
    if (event.key === "Enter" && now() - compositionEndAt < POST_COMPOSITION_ENTER_GUARD_MS) {
      return { preventDefault: true, stopPropagation: true };
    }

    if (MODIFIER_ONLY_KEYS.has(event.key)) {
      return { preventDefault: false, stopPropagation: false };
    }

    const shortcut = resolveBrowserShortcutAction(event, deps.platform);
    if (shortcut.kind === "hostShortcut") {
      return { preventDefault: false, stopPropagation: false };
    }
    if (shortcut.kind === "browserAction") {
      deps.onBrowserAction?.(shortcut.action);
      return { preventDefault: true, stopPropagation: true };
    }
    if (shortcut.kind === "clipboard") {
      if (shortcut.command === "paste") {
        // Let native textarea `paste` event fire so `clipboardData` works cleanly in all WebViews
        return { preventDefault: false, stopPropagation: true };
      }
      deps.onClipboardCommand(shortcut.command);
      return { preventDefault: true, stopPropagation: true };
    }
    if (shortcut.kind === "semanticKey") {
      deps.onDispatchKey({
        eventType: "keyDown",
        key: event.key,
        code: event.code ?? "",
        windowsVirtualKeyCode: resolveVirtualKeyCode(event.key, event.keyCode),
        modifiers: modifierMaskOf(event),
        semanticCommand: shortcut.command,
      });
      return { preventDefault: true, stopPropagation: true };
    }

    const modifiers = modifierMaskOf(event);
    const hasNonShiftModifier = event.ctrlKey || event.metaKey || event.altKey;
    const isAscii = isAsciiPrintableKey(event.key);

    if (isAscii && !hasNonShiftModifier) {
      lastKeyDownHandledAsciiAt = now();
      lastKeyDownHandledChar = event.key;
      deps.onDispatchKey({
        eventType: "keyDown",
        key: event.key,
        code: event.code ?? "",
        windowsVirtualKeyCode: resolveVirtualKeyCode(event.key, event.keyCode),
        modifiers,
        text: event.key,
      });
      return { preventDefault: true, stopPropagation: true };
    }

    // Non-ASCII single char typed directly without composition (e.g. Chinese punctuation) -> let onInput / insertText handle cleanly
    if (event.key.length === 1 && !isAscii && !hasNonShiftModifier) {
      return { preventDefault: false, stopPropagation: true };
    }

    // Control / navigation keys or modified keys
    deps.onDispatchKey({
      eventType: "keyDown",
      key: event.key,
      code: event.code ?? "",
      windowsVirtualKeyCode: resolveVirtualKeyCode(event.key, event.keyCode),
      modifiers,
    });
    return { preventDefault: true, stopPropagation: true };
  }

  function handleKeyUp(event: BrowserKeyEventLike): boolean {
    if (
      isCompositionLike(
        { isComposing: Boolean(event.isComposing), keyCode: event.keyCode ?? 0 },
        composing,
      )
    ) {
      return false;
    }
    if (MODIFIER_ONLY_KEYS.has(event.key)) return false;
    const shortcut = resolveBrowserShortcutAction(event, deps.platform);
    if (shortcut.kind !== "passthrough") return false;
    const hasNonShiftModifier = event.ctrlKey || event.metaKey || event.altKey;
    if (event.key.length === 1 && !isAsciiPrintableKey(event.key) && !hasNonShiftModifier) {
      return false;
    }
    deps.onDispatchKey({
      eventType: "keyUp",
      key: event.key,
      code: event.code ?? "",
      windowsVirtualKeyCode: resolveVirtualKeyCode(event.key, event.keyCode),
      modifiers: modifierMaskOf(event),
    });
    return true;
  }

  function handleInputFallback(value: string): boolean {
    if (composing || !value) return false;
    // Prevent double-insertion if keyDown already dispatched the exact ASCII character
    if (
      value === lastKeyDownHandledChar &&
      now() - lastKeyDownHandledAsciiAt < 40
    ) {
      lastKeyDownHandledChar = "";
      return false;
    }
    deps.onInsertText(value);
    return true;
  }

  function handlePasteText(text: string): boolean {
    if (!text) return false;
    deps.onInsertText(text);
    return true;
  }

  return {
    isComposing: () => composing,
    handleCompositionStart,
    handleCompositionUpdate,
    handleCompositionEnd,
    handleKeyDown,
    handleKeyUp,
    handleInputFallback,
    handlePasteText,
  };
}

const LEGACY_BROWSER_APPROVAL_VARIANTS: ReadonlySet<string> = new Set([
  "openBrowserUrl",
  "clickBrowserPixel",
  "browserAction",
  "executeBrowserJavascript",
  "openBrowserSetup",
  "confirmBrowserSetup",
  "captureBrowserScreenshot",
]);

export function isBrowserApprovalRequest(item: {
  variant: string;
  permissionAction?: string | null;
  mcpServer?: string | null;
  mcpTool?: string | null;
  title?: string | null;
}): boolean {
  if (LEGACY_BROWSER_APPROVAL_VARIANTS.has(item.variant)) return true;
  const server = (item.mcpServer ?? "").trim().toLowerCase();
  if (server === "anticode-browser") return true;
  const tool = (item.mcpTool ?? "").trim().toLowerCase();
  if (tool.startsWith("browser_")) return true;
  return false;
}
