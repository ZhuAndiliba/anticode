import assert from "node:assert/strict";
import test from "node:test";
import {
  detectHostPlatform,
  formatKeyboardEventCombo,
  formatShortcutDisplay,
  formatShortcutTokens,
  matchesShortcutCombo,
  parseShortcutCombo,
  platformModifierHint,
} from "./hotkeys.ts";

const press = (key, modifiers = {}) => ({
  key,
  ctrlKey: false,
  metaKey: false,
  shiftKey: false,
  altKey: false,
  ...modifiers,
});

test("detectHostPlatform distinguishes macOS, Windows, and Linux", () => {
  assert.equal(detectHostPlatform({ platform: "MacIntel", userAgent: "Mozilla/5.0 (Macintosh)" }), "macos");
  assert.equal(detectHostPlatform({ userAgentData: { platform: "macOS" }, platform: "" }), "macos");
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
});
