import assert from "node:assert/strict";
import test from "node:test";
import {
  CURRENT_KEYBINDINGS_VERSION,
  detectHostPlatform,
  formatKeyboardEventCombo,
  formatShortcutDisplay,
  formatShortcutTokens,
  isTerminalControlShortcut,
  isUnmodifiedFunctionShortcut,
  matchesShortcutCombo,
  matchesShortcutSearchQuery,
  migrateLegacyCustomKeybindings,
  parseShortcutCombo,
  platformModifierHint,
  shouldBypassGlobalShortcut,
  shouldCloseTabOnShortcut,
} from "./hotkeys.ts";

const press = (key, modifiers = {}) => ({
  key,
  ctrlKey: false,
  metaKey: false,
  shiftKey: false,
  altKey: false,
  ...modifiers,
});

test("detectHostPlatform distinguishes macOS, Windows, and Linux in priority order", () => {
  assert.equal(detectHostPlatform({ platform: "MacIntel", userAgent: "Mozilla/5.0 (Macintosh)" }), "macos");
  assert.equal(detectHostPlatform({ userAgentData: { platform: "macOS" }, platform: "" }), "macos");
  assert.equal(detectHostPlatform({ userAgentData: { platform: "Linux" }, userAgent: "Mozilla/5.0 (Macintosh)" }), "linux");
  assert.equal(detectHostPlatform({ platform: "Win32", userAgent: "Mozilla/5.0 (Windows NT 10.0)" }), "windows");
  assert.equal(detectHostPlatform({ platform: "Linux x86_64", userAgent: "Mozilla/5.0 (X11; Linux x86_64)" }), "linux");
  assert.equal(detectHostPlatform({ platform: "", userAgent: "" }), "linux");
});

test("formatShortcutDisplay and tokens render platform-specific modifier labels for macOS, Windows, and Linux", () => {
  assert.equal(formatShortcutDisplay("Mod+K", "macos"), "⌘K");
  assert.deepEqual(formatShortcutTokens("Mod+K", "macos"), ["⌘", "K"]);
  assert.equal(formatShortcutDisplay("Mod+K", "windows"), "Ctrl+K");
  assert.deepEqual(formatShortcutTokens("Mod+K", "windows"), ["Ctrl", "K"]);
  assert.equal(formatShortcutDisplay("Mod+K", "linux"), "Ctrl+K");
  assert.deepEqual(formatShortcutTokens("Mod+K", "linux"), ["Ctrl", "K"]);

  // macOS orders modifiers Control -> Option -> Shift -> Command
  assert.equal(formatShortcutDisplay("Mod+Shift+B", "macos"), "⇧⌘B");
  assert.deepEqual(formatShortcutTokens("Mod+Shift+B", "macos"), ["⇧", "⌘", "B"]);
  assert.equal(formatShortcutDisplay("Mod+Shift+B", "windows"), "Ctrl+Shift+B");
  assert.equal(formatShortcutDisplay("Mod+Shift+B", "linux"), "Ctrl+Shift+B");

  assert.equal(formatShortcutDisplay("Mod+Alt+F", "macos"), "⌥⌘F");
  assert.equal(formatShortcutDisplay("Mod+Alt+F", "windows"), "Ctrl+Alt+F");
  assert.equal(formatShortcutDisplay("Mod+Alt+F", "linux"), "Ctrl+Alt+F");

  // Explicit Meta differs across all three OSes: ⌘ vs Win vs Super
  assert.equal(formatShortcutDisplay("Meta+K", "macos"), "⌘K");
  assert.equal(formatShortcutDisplay("Meta+K", "windows"), "Win+K");
  assert.equal(formatShortcutDisplay("Meta+K", "linux"), "Super+K");

  // Explicit Ctrl stays Control on macOS
  assert.equal(formatShortcutDisplay("Ctrl+`", "macos"), "⌃`");
  assert.equal(formatShortcutDisplay("Ctrl+`", "windows"), "Ctrl+`");
  assert.equal(formatShortcutDisplay("Ctrl+`", "linux"), "Ctrl+`");

  // Full modifier ordering and special keys
  assert.equal(formatShortcutDisplay("Ctrl+Alt+Shift+Meta+Enter", "macos"), "⌃⌥⇧⌘Enter");
  assert.equal(formatShortcutDisplay("Ctrl+Alt+Shift+Meta+Enter", "windows"), "Ctrl+Alt+Shift+Win+Enter");
  assert.equal(formatShortcutDisplay("Ctrl+Alt+Shift+Meta+Enter", "linux"), "Ctrl+Alt+Shift+Super+Enter");

  assert.equal(formatShortcutDisplay("Mod+,", "macos"), "⌘,");
  assert.equal(formatShortcutDisplay("Mod+,", "windows"), "Ctrl+,");
  assert.equal(formatShortcutDisplay("Mod+,", "linux"), "Ctrl+,");

  assert.equal(platformModifierHint("macos"), "⌘ / ⌃ / ⌥");
  assert.equal(platformModifierHint("windows"), "Ctrl / Alt / Win");
  assert.equal(platformModifierHint("linux"), "Ctrl / Alt / Super");
});

test("matchesShortcutCombo resolves Mod per platform without hijacking native macOS Ctrl chords", () => {
  const cmdK = press("k", { metaKey: true });
  const ctrlK = press("k", { ctrlKey: true });

  assert.equal(matchesShortcutCombo(cmdK, "Mod+K", "macos"), true);
  assert.equal(matchesShortcutCombo(ctrlK, "Mod+K", "macos"), false);

  assert.equal(matchesShortcutCombo(ctrlK, "Mod+K", "windows"), true);
  assert.equal(matchesShortcutCombo(cmdK, "Mod+K", "windows"), false);

  assert.equal(matchesShortcutCombo(ctrlK, "Mod+K", "linux"), true);
  assert.equal(matchesShortcutCombo(cmdK, "Mod+K", "linux"), false);

  // Explicit Ctrl+` works on all platforms
  const ctrlBacktick = press("`", { ctrlKey: true });
  assert.equal(matchesShortcutCombo(ctrlBacktick, "Ctrl+`", "macos"), true);
  assert.equal(matchesShortcutCombo(ctrlBacktick, "Ctrl+`", "windows"), true);
  assert.equal(matchesShortcutCombo(ctrlBacktick, "Ctrl+`", "linux"), true);
});

test("formatKeyboardEventCombo preserves distinct Ctrl/Meta modifiers and decodes macOS Option dead keys", () => {
  assert.equal(formatKeyboardEventCombo(press("k", { metaKey: true })), "Meta+K");
  assert.equal(formatKeyboardEventCombo(press("k", { ctrlKey: true })), "Ctrl+K");
  assert.equal(formatKeyboardEventCombo(press("b", { metaKey: true, shiftKey: true })), "Shift+Meta+B");

  // macOS Option+Command+F produces event.key === "ƒ" with code === "KeyF"
  const macOptCmdF = press("ƒ", { metaKey: true, altKey: true, code: "KeyF" });
  assert.equal(formatKeyboardEventCombo(macOptCmdF), "Alt+Meta+F");
  assert.equal(matchesShortcutCombo(macOptCmdF, "Mod+Alt+F", "macos"), true);

  // Bare modifier or Shift-only letter should not record as a shortcut
  assert.equal(formatKeyboardEventCombo(press("Meta", { metaKey: true })), null);
  assert.equal(formatKeyboardEventCombo(press("A", { shiftKey: true })), null);
  assert.equal(formatKeyboardEventCombo(press("a")), null);

  // Function keys are valid shortcuts
  assert.equal(formatKeyboardEventCombo(press("F2")), "F2");
  assert.equal(formatKeyboardEventCombo(press("F8", { shiftKey: true })), "Shift+F8");
});

test("parseShortcutCombo normalizes legacy aliases and preserves + as a key", () => {
  assert.deepEqual(parseShortcutCombo("Cmd+Shift+L", "macos"), {
    ctrl: false,
    alt: false,
    shift: true,
    meta: true,
    key: "L",
  });
  assert.deepEqual(parseShortcutCombo("Super+Alt+Space", "linux"), {
    ctrl: false,
    alt: true,
    shift: false,
    meta: true,
    key: "Space",
  });
  assert.deepEqual(parseShortcutCombo("Mod++", "windows"), {
    ctrl: true,
    alt: false,
    shift: false,
    meta: false,
    key: "+",
  });

  // Malformed multi-key or out-of-order combos must be rejected
  assert.equal(parseShortcutCombo("Ctrl+A+B", "windows"), null);
  assert.equal(parseShortcutCombo("A+Ctrl", "windows"), null);
  assert.equal(parseShortcutCombo("Mod+++", "windows"), null);
  assert.equal(parseShortcutCombo("Ctrl", "windows"), null);
});

test("AltGr and non-QWERTY layouts are not broken by physical-code fallback", () => {
  // European AltGr+F typing "[" on QWERTZ (ctrlKey + altKey + AltGraph) must not match Mod+Alt+F
  const altGrBracket = press("[", {
    ctrlKey: true,
    altKey: true,
    code: "KeyF",
    getModifierState: (mod) => mod === "AltGraph",
  });
  assert.equal(matchesShortcutCombo(altGrBracket, "Mod+Alt+F", "windows"), false);
  assert.equal(matchesShortcutCombo(altGrBracket, "Mod+Alt+F", "linux"), false);
  assert.equal(formatKeyboardEventCombo(altGrBracket), null);

  // Even without getModifierState, ASCII "[" on physical KeyF must stay "[" rather than rewriting to "F"
  const syntheticBracket = press("[", { ctrlKey: true, altKey: true, code: "KeyF" });
  assert.equal(matchesShortcutCombo(syntheticBracket, "Mod+Alt+F", "windows"), false);

  // Non-QWERTY layouts keep event.key for normal ASCII keys under Alt
  const azertyAltA = press("a", { altKey: true, code: "KeyQ" });
  assert.equal(formatKeyboardEventCombo(azertyAltA), "Alt+A");
  assert.equal(matchesShortcutCombo(azertyAltA, "Alt+A", "linux"), true);
  assert.equal(matchesShortcutCombo(azertyAltA, "Alt+Q", "linux"), false);

  const qwertzCtrlAltZ = press("z", { ctrlKey: true, altKey: true, code: "KeyY" });
  assert.equal(formatKeyboardEventCombo(qwertzCtrlAltZ), "Ctrl+Alt+Z");

  // Alt+Shift+= produces "+" and should preserve "+"
  const altShiftPlus = press("+", { altKey: true, shiftKey: true, code: "Equal" });
  assert.equal(formatKeyboardEventCombo(altShiftPlus), "Alt+Shift++");

  // macOS Option dead key and Chinese IME punctuation still fall back to physical code
  const macDeadE = press("Dead", { metaKey: true, altKey: true, code: "KeyE" });
  assert.equal(matchesShortcutCombo(macDeadE, "Mod+Alt+E", "macos"), true);
  const zhComma = press("，", { metaKey: true, code: "Comma" });
  assert.equal(matchesShortcutCombo(zhComma, "Mod+,", "macos"), true);
  const zhBacktick = press("·", { ctrlKey: true, code: "Backquote" });
  assert.equal(matchesShortcutCombo(zhBacktick, "Ctrl+`", "windows"), true);
});

test("macOS Mod+R / Mod+P do not hijack native Ctrl+R / Ctrl+P", () => {
  const ctrlP = press("p", { ctrlKey: true });
  const ctrlR = press("r", { ctrlKey: true });
  const cmdP = press("p", { metaKey: true });
  const cmdR = press("r", { metaKey: true });

  assert.equal(matchesShortcutCombo(ctrlP, "Mod+P", "macos"), false);
  assert.equal(matchesShortcutCombo(ctrlR, "Mod+R", "macos"), false);
  assert.equal(matchesShortcutCombo(cmdP, "Mod+P", "macos"), true);
  assert.equal(matchesShortcutCombo(cmdR, "Mod+R", "macos"), true);
  assert.equal(matchesShortcutCombo(ctrlP, "Mod+P", "windows"), true);
  assert.equal(matchesShortcutCombo(ctrlR, "Mod+R", "linux"), true);
});

test("isUnmodifiedFunctionShortcut identifies bare and Shift-only F1-F24 bindings", () => {
  assert.equal(isUnmodifiedFunctionShortcut("F2", "macos"), true);
  assert.equal(isUnmodifiedFunctionShortcut("Shift+F8", "windows"), true);
  assert.equal(isUnmodifiedFunctionShortcut("Mod+F2", "macos"), false);
  assert.equal(isUnmodifiedFunctionShortcut("Alt+F4", "windows"), false);
  assert.equal(isUnmodifiedFunctionShortcut("Mod+K", "linux"), false);
});

test("migrateLegacyCustomKeybindings migrates v0 macOS Ctrl bindings once without flipping v2 choices", () => {
  const legacy = {
    globalSearch: "Ctrl+J",
    openBtw: "Ctrl+Shift+B",
    zoomIn: "Ctrl++",
    altOnly: "Alt+K",
    fnOnly: "F2",
  };

  // macOS v0 -> Ctrl rewritten to Mod so legacy Cmd recordings keep working on Cmd
  assert.deepEqual(migrateLegacyCustomKeybindings(legacy, 0, "macos"), {
    globalSearch: "Mod+J",
    openBtw: "Mod+Shift+B",
    zoomIn: "Mod++",
    altOnly: "Alt+K",
    fnOnly: "F2",
  });

  // macOS v2 -> explicit Ctrl recordings are preserved untouched
  assert.deepEqual(
    migrateLegacyCustomKeybindings({ globalSearch: "Ctrl+K" }, CURRENT_KEYBINDINGS_VERSION, "macos"),
    { globalSearch: "Ctrl+K" },
  );

  // Windows & Linux v0 -> Ctrl stays Ctrl
  assert.deepEqual(migrateLegacyCustomKeybindings(legacy, 0, "windows"), legacy);
  assert.deepEqual(migrateLegacyCustomKeybindings(legacy, 0, "linux"), legacy);
});

test("matchesShortcutSearchQuery supports macOS modifier aliases without false substring matches", () => {
  // "cmd" / "command" match Command shortcuts, not Control or bare F-keys
  assert.equal(matchesShortcutSearchQuery("Mod+K", "cmd", "macos"), true);
  assert.equal(matchesShortcutSearchQuery("Mod+K", "command", "macos"), true);
  assert.equal(matchesShortcutSearchQuery("Ctrl+`", "cmd", "macos"), false);
  assert.equal(matchesShortcutSearchQuery("F2", "command", "macos"), false);

  // Compound alias queries narrow to the matching key
  assert.equal(matchesShortcutSearchQuery("Mod+K", "cmd+k", "macos"), true);
  assert.equal(matchesShortcutSearchQuery("Mod+K", "command+k", "macos"), true);
  assert.equal(matchesShortcutSearchQuery("Mod+K", "cmd k", "macos"), true);
  assert.equal(matchesShortcutSearchQuery("Mod+N", "cmd+k", "macos"), false);
  assert.equal(matchesShortcutSearchQuery("Mod+Shift+B", "cmd+shift+b", "macos"), true);
  assert.equal(matchesShortcutSearchQuery("Mod+Shift+B", "shift+cmd+b", "macos"), true);
  assert.equal(matchesShortcutSearchQuery("Mod+Alt+F", "option+cmd+f", "macos"), true);

  // Single letters like "n", "c", "o", "m", "a", "d" must NOT falsely match unrelated ⌘ shortcuts
  assert.equal(matchesShortcutSearchQuery("Mod+N", "n", "macos"), true);
  assert.equal(matchesShortcutSearchQuery("Mod+K", "n", "macos"), false);
  for (const ch of ["c", "o", "m", "a", "d"]) {
    assert.equal(matchesShortcutSearchQuery("Mod+K", ch, "macos"), false, `unexpected match for "${ch}"`);
  }

  // Windows / Linux queries
  assert.equal(matchesShortcutSearchQuery("Mod+K", "ctrl+k", "windows"), true);
  assert.equal(matchesShortcutSearchQuery("Mod+K", "control+k", "linux"), true);
  assert.equal(matchesShortcutSearchQuery("Meta+K", "win+k", "windows"), true);
  assert.equal(matchesShortcutSearchQuery("Meta+K", "super+k", "linux"), true);
  assert.equal(matchesShortcutSearchQuery("Meta+K", "win+k", "linux"), false);
});

test("terminal control shortcuts yield inside xterm without breaking Ctrl+` or macOS Cmd shortcuts", () => {
  // Plain Ctrl+letter chords are terminal control sequences on all platforms
  assert.equal(isTerminalControlShortcut("Ctrl+W", "macos"), true);
  assert.equal(isTerminalControlShortcut("Ctrl+K", "macos"), true);
  assert.equal(isTerminalControlShortcut("Mod+W", "linux"), true);
  assert.equal(isTerminalControlShortcut("Mod+P", "windows"), true);
  assert.equal(isTerminalControlShortcut("Mod+K", "linux"), true);

  // macOS Cmd shortcuts and Ctrl+` / Mod+, / Shift chords are NOT terminal control sequences
  assert.equal(isTerminalControlShortcut("Mod+W", "macos"), false);
  assert.equal(isTerminalControlShortcut("Mod+K", "macos"), false);
  assert.equal(isTerminalControlShortcut("Ctrl+`", "macos"), false);
  assert.equal(isTerminalControlShortcut("Ctrl+`", "linux"), false);
  assert.equal(isTerminalControlShortcut("Mod+,", "linux"), false);
  assert.equal(isTerminalControlShortcut("Mod+Shift+B", "linux"), false);

  // Global shortcut bypass in terminal
  assert.equal(shouldBypassGlobalShortcut("Mod+K", { inTerminal: true }, "linux"), true);
  assert.equal(shouldBypassGlobalShortcut("Mod+P", { inTerminal: true }, "windows"), true);
  assert.equal(shouldBypassGlobalShortcut("Mod+K", { inTerminal: true }, "macos"), false);
  assert.equal(shouldBypassGlobalShortcut("Ctrl+K", { inTerminal: true }, "macos"), true);
  assert.equal(shouldBypassGlobalShortcut("Mod+,", { inTerminal: true }, "linux"), false);
  assert.equal(shouldBypassGlobalShortcut("F2", { inMonaco: true }, "macos"), true);
  assert.equal(shouldBypassGlobalShortcut("F2", { inTerminal: true }, "linux"), true);
});

test("shouldCloseTabOnShortcut handles Mod+W cleanly across macOS and Windows/Linux", () => {
  const cmdW = press("w", { metaKey: true });
  const ctrlW = press("w", { ctrlKey: true });

  // macOS: Cmd+W closes tabs everywhere (including Terminal); Ctrl+W stays untouched for shell
  assert.equal(shouldCloseTabOnShortcut(cmdW, { inTerminal: false }, "macos"), true);
  assert.equal(shouldCloseTabOnShortcut(cmdW, { inTerminal: true }, "macos"), true);
  assert.equal(shouldCloseTabOnShortcut(ctrlW, { inTerminal: false }, "macos"), false);
  assert.equal(shouldCloseTabOnShortcut(ctrlW, { inTerminal: true }, "macos"), false);

  // Windows & Linux: Ctrl+W closes tabs outside xterm, passes through inside xterm
  assert.equal(shouldCloseTabOnShortcut(ctrlW, { inTerminal: false }, "windows"), true);
  assert.equal(shouldCloseTabOnShortcut(ctrlW, { inTerminal: true }, "windows"), false);
  assert.equal(shouldCloseTabOnShortcut(ctrlW, { inTerminal: false }, "linux"), true);
  assert.equal(shouldCloseTabOnShortcut(ctrlW, { inTerminal: true }, "linux"), false);
});

test("composer Mod+Z / Mod+Shift+Z / Mod+Y / Mod+R never hijack macOS Ctrl chords", () => {
  assert.equal(matchesShortcutCombo(press("z", { metaKey: true }), "Mod+Z", "macos"), true);
  assert.equal(matchesShortcutCombo(press("z", { ctrlKey: true }), "Mod+Z", "macos"), false);
  assert.equal(matchesShortcutCombo(press("z", { metaKey: true, shiftKey: true }), "Mod+Shift+Z", "macos"), true);
  assert.equal(matchesShortcutCombo(press("y", { ctrlKey: true }), "Mod+Y", "macos"), false);
  assert.equal(matchesShortcutCombo(press("r", { ctrlKey: true }), "Mod+R", "macos"), false);
  assert.equal(matchesShortcutCombo(press("r", { metaKey: true }), "Mod+R", "macos"), true);

  assert.equal(matchesShortcutCombo(press("z", { ctrlKey: true }), "Mod+Z", "windows"), true);
  assert.equal(matchesShortcutCombo(press("y", { ctrlKey: true }), "Mod+Y", "linux"), true);
  assert.equal(matchesShortcutCombo(press("r", { ctrlKey: true }), "Mod+R", "linux"), true);
});

test("browser canvas focus bypasses page shortcuts while preserving Mod+W / Mod+, / Ctrl+`", () => {
  assert.equal(shouldBypassGlobalShortcut("Mod+F", { inBrowser: true }, "macos"), true);
  assert.equal(shouldBypassGlobalShortcut("Mod+P", { inBrowser: true }, "windows"), true);
  assert.equal(shouldBypassGlobalShortcut("Mod+R", { inBrowser: true }, "macos"), true);
  assert.equal(shouldBypassGlobalShortcut("Mod+Shift+R", { inBrowser: true }, "linux"), true);
  assert.equal(shouldBypassGlobalShortcut("F5", { inBrowser: true }, "windows"), true);
  assert.equal(shouldBypassGlobalShortcut("Mod+,", { inBrowser: true }, "macos"), false);
  assert.equal(shouldBypassGlobalShortcut("Ctrl+`", { inBrowser: true }, "macos"), false);
  assert.equal(shouldBypassGlobalShortcut("Mod+K", { inBrowser: true }, "macos"), false);

  // Mod+W still routes to closeActiveWorkspaceTab so Browser can close active sub-tab
  assert.equal(shouldCloseTabOnShortcut(press("w", { metaKey: true }), { inBrowser: true }, "macos"), true);
  assert.equal(shouldCloseTabOnShortcut(press("w", { ctrlKey: true }), { inBrowser: true }, "windows"), true);
});

