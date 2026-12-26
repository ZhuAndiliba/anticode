import assert from "node:assert/strict";
import test from "node:test";
import {
  computeImeAnchorCssPos,
  createBrowserImeController,
  isBrowserApprovalRequest,
  resolveBrowserShortcutAction,
} from "./browserIme.ts";

const makeKey = (key, overrides = {}) => ({
  key,
  code: overrides.code ?? "",
  keyCode: overrides.keyCode ?? 0,
  isComposing: false,
  ctrlKey: false,
  metaKey: false,
  shiftKey: false,
  altKey: false,
  ...overrides,
});

test("Chinese IME composition commits once via insertText and suppresses WKWebView phantom Enter", () => {
  let clock = 1000;
  const inserted = [];
  const keys = [];
  const ctl = createBrowserImeController({
    platform: "macos",
    now: () => clock,
    onInsertText: (text) => inserted.push(text),
    onDispatchKey: (payload) => keys.push(payload),
    onClipboardCommand: () => {},
  });

  ctl.handleCompositionStart();
  ctl.handleCompositionUpdate("nihao");
  // Keys during composition are blocked from keyDown dispatch
  const during = ctl.handleKeyDown(makeKey("a", { keyCode: 229, isComposing: true }));
  assert.equal(during.preventDefault, false);
  assert.equal(keys.length, 0);

  ctl.handleCompositionEnd("你好世界", "");
  assert.deepEqual(inserted, ["你好世界"]);

  // Phantom Enter 10ms after compositionend must be swallowed
  clock += 10;
  const phantomEnter = ctl.handleKeyDown(makeKey("Enter", { keyCode: 13 }));
  assert.equal(phantomEnter.preventDefault, true);
  assert.equal(keys.length, 0);

  // Real Enter 50ms later dispatches normally
  clock += 50;
  ctl.handleKeyDown(makeKey("Enter", { keyCode: 13 }));
  assert.equal(keys.length, 1);
  assert.equal(keys[0].key, "Enter");
});

test("ASCII typing does not double-insert between keyDown and input fallback", () => {
  let clock = 2000;
  const inserted = [];
  const keys = [];
  const ctl = createBrowserImeController({
    platform: "windows",
    now: () => clock,
    onInsertText: (text) => inserted.push(text),
    onDispatchKey: (payload) => keys.push(payload),
    onClipboardCommand: () => {},
  });

  const res = ctl.handleKeyDown(makeKey("a", { code: "KeyA", keyCode: 65 }));
  assert.equal(res.preventDefault, true);
  assert.equal(keys.length, 1);
  assert.equal(keys[0].text, "a");

  // Immediate input fallback with same char is ignored
  clock += 5;
  assert.equal(ctl.handleInputFallback("a"), false);
  assert.equal(inserted.length, 0);

  // Direct Chinese punctuation without composition goes through input fallback cleanly
  const punct = ctl.handleKeyDown(makeKey("，"));
  assert.equal(punct.preventDefault, false);
  assert.equal(ctl.handleInputFallback("，"), true);
  assert.deepEqual(inserted, ["，"]);
});

test("cross-OS shortcuts split clipboard, semantic editing, browser actions, and host shortcuts", () => {
  assert.deepEqual(resolveBrowserShortcutAction(makeKey("c", { metaKey: true }), "macos"), {
    kind: "clipboard",
    command: "copy",
  });
  assert.deepEqual(resolveBrowserShortcutAction(makeKey("v", { ctrlKey: true }), "windows"), {
    kind: "clipboard",
    command: "paste",
  });
  assert.deepEqual(resolveBrowserShortcutAction(makeKey("a", { metaKey: true }), "macos"), {
    kind: "semanticKey",
    command: "selectAll",
  });
  assert.deepEqual(resolveBrowserShortcutAction(makeKey("z", { metaKey: true, shiftKey: true }), "macos"), {
    kind: "semanticKey",
    command: "redo",
  });
  assert.deepEqual(resolveBrowserShortcutAction(makeKey("r", { metaKey: true }), "macos"), {
    kind: "browserAction",
    action: "reload",
  });
  assert.deepEqual(resolveBrowserShortcutAction(makeKey("ArrowLeft", { altKey: true }), "windows"), {
    kind: "browserAction",
    action: "back",
  });
  // Host-owned shortcuts stay reserved for AntiCode
  assert.deepEqual(resolveBrowserShortcutAction(makeKey("w", { metaKey: true }), "macos"), {
    kind: "hostShortcut",
  });
  assert.deepEqual(resolveBrowserShortcutAction(makeKey(",", { ctrlKey: true }), "linux"), {
    kind: "hostShortcut",
  });
  assert.deepEqual(resolveBrowserShortcutAction(makeKey("`", { ctrlKey: true }), "macos"), {
    kind: "hostShortcut",
  });
});

test("computeImeAnchorCssPos clamps caret or fallback click inside canvas bounds", () => {
  assert.deepEqual(
    computeImeAnchorCssPos({ x: 120, y: 200, width: 2, height: 18 }, null, { width: 500, height: 400 }),
    { x: 120, y: 218 },
  );
  assert.deepEqual(
    computeImeAnchorCssPos(null, { x: 499, y: 398 }, { width: 500, height: 400 }),
    { x: 496, y: 376 },
  );
});

test("isBrowserApprovalRequest recognizes legacy browser variants and anticode-browser MCP", () => {
  assert.equal(isBrowserApprovalRequest({ variant: "clickBrowserPixel" }), true);
  assert.equal(
    isBrowserApprovalRequest({ variant: "mcp", mcpServer: "anticode-browser", mcpTool: "browser_click" }),
    true,
  );
  assert.equal(isBrowserApprovalRequest({ variant: "runCommand" }), false);
  assert.equal(
    isBrowserApprovalRequest({ variant: "mcp", mcpServer: "postgres", mcpTool: "query" }),
    false,
  );
});
