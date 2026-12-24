import assert from "node:assert/strict";
import test from "node:test";
import {
  DEFAULT_TURN_INDEX_ATTR,
  areAllIndexesMounted,
  assembleCrossVirtualCopyText,
  attachLongSelection,
  computePinnedRangeFromSelection,
  extractMessagePlainText,
  shouldHandleSelectAllShortcut,
} from "./longSelection.ts";

// ---------------------------------------------------------------------------
// Pure algorithm tests (zero DOM)
// ---------------------------------------------------------------------------

test("computePinnedRangeFromSelection handles forward and backward cross-row ranges and pins only endpoints", () => {
  const forward = computePinnedRangeFromSelection(2, 150, 200);
  assert.deepEqual(forward, { start: 2, end: 150, pinned: [2, 150] });

  const backward = computePinnedRangeFromSelection(150, 2, 200);
  assert.deepEqual(backward, { start: 2, end: 150, pinned: [2, 150] });
});

test("computePinnedRangeFromSelection deduplicates single-row selections and clamps out-of-bounds indexes", () => {
  assert.deepEqual(computePinnedRangeFromSelection(4, 4, 10), {
    start: 4,
    end: 4,
    pinned: [4],
  });

  assert.deepEqual(computePinnedRangeFromSelection(-5, 99, 10), {
    start: 0,
    end: 9,
    pinned: [0, 9],
  });

  // One endpoint inside the list and the other outside still pins the in-list endpoint.
  assert.deepEqual(computePinnedRangeFromSelection(3, null, 10), {
    start: 3,
    end: 3,
    pinned: [3],
  });
  assert.deepEqual(computePinnedRangeFromSelection(null, 7, 10), {
    start: 7,
    end: 7,
    pinned: [7],
  });

  // Empty list or both null returns null.
  assert.equal(computePinnedRangeFromSelection(0, 1, 0), null);
  assert.equal(computePinnedRangeFromSelection(null, null, 10), null);
  assert.equal(computePinnedRangeFromSelection(Number.NaN, null, 10), null);
});

test("areAllIndexesMounted checks full range continuity accurately", () => {
  const full = new Set([2, 3, 4, 5]);
  assert.equal(areAllIndexesMounted(2, 5, full), true);
  assert.equal(areAllIndexesMounted(5, 2, full), true);
  assert.equal(areAllIndexesMounted(3, 3, full), true);

  const hole = new Set([2, 3, 5]);
  assert.equal(areAllIndexesMounted(2, 5, hole), false);
  assert.equal(areAllIndexesMounted(2, 3, hole), true);
});

test("assembleCrossVirtualCopyText returns null for single-row or fully mounted selections (native rich copy)", () => {
  const calls = [];
  const middle = (idx) => {
    calls.push(idx);
    return `turn-${idx}`;
  };

  // Single row
  assert.equal(
    assembleCrossVirtualCopyText({
      start: 3,
      end: 3,
      startEdgeText: "hello",
      endEdgeText: "hello",
      getMiddlePlainText: middle,
    }),
    null,
  );

  // Multi-row, all mounted
  assert.equal(
    assembleCrossVirtualCopyText({
      start: 1,
      end: 4,
      startEdgeText: "part A",
      endEdgeText: "part D",
      getMiddlePlainText: middle,
      mountedIndexes: new Set([1, 2, 3, 4]),
    }),
    null,
  );

  assert.deepEqual(calls, []);
});

test("assembleCrossVirtualCopyText stitches partial edge texts with unmounted middle plain text", () => {
  const model = {
    1: "full turn 1 (should not be used)",
    2: "  middle turn 2  ",
    3: "middle turn 3",
    4: "full turn 4 (should not be used)",
  };

  const result = assembleCrossVirtualCopyText({
    start: 1,
    end: 4,
    startEdgeText: "selected tail of turn 1",
    endEdgeText: "selected head of turn 4",
    getMiddlePlainText: (i) => model[i] ?? "",
    mountedIndexes: new Set([1, 4]),
  });

  assert.equal(
    result,
    "selected tail of turn 1\n\nmiddle turn 2\n\nmiddle turn 3\n\nselected head of turn 4",
  );
});

test("assembleCrossVirtualCopyText filters out empty or whitespace-only middle and edge segments", () => {
  const model = {
    1: "   ",
    2: "",
    3: "\n\t  ",
    4: "actual middle content",
    5: "",
  };

  const result = assembleCrossVirtualCopyText({
    start: 0,
    end: 6,
    startEdgeText: "  first partial  ",
    endEdgeText: "   ",
    getMiddlePlainText: (i) => model[i] ?? "",
    mountedIndexes: new Set([0, 6]),
  });

  assert.equal(result, "first partial\n\nactual middle content");
});

test("shouldHandleSelectAllShortcut intercepts Cmd+A / Ctrl+A only when history is active and unobstructed", () => {
  const base = {
    key: "a",
    metaKey: true,
    ctrlKey: false,
    altKey: false,
    shiftKey: false,
    defaultPrevented: false,
    isComposing: false,
    lastPointerInHistory: true,
    focusInEditable: false,
    hasOpenModal: false,
    totalCount: 12,
  };

  // Cmd+A and uppercase A
  assert.equal(shouldHandleSelectAllShortcut(base), true);
  assert.equal(shouldHandleSelectAllShortcut({ ...base, key: "A" }), true);
  // Ctrl+A (Windows/Linux)
  assert.equal(shouldHandleSelectAllShortcut({ ...base, metaKey: false, ctrlKey: true }), true);
  // Platform-specific check
  assert.equal(shouldHandleSelectAllShortcut({ ...base, platform: "macos" }), true);
  assert.equal(
    shouldHandleSelectAllShortcut({ ...base, metaKey: false, ctrlKey: true, platform: "macos" }),
    false,
  );
  assert.equal(
    shouldHandleSelectAllShortcut({ ...base, metaKey: false, ctrlKey: true, platform: "other" }),
    true,
  );
});

test("shouldHandleSelectAllShortcut yields to editable focus, modals, non-history clicks, IME, modifiers, and empty lists", () => {
  const base = {
    key: "a",
    metaKey: true,
    ctrlKey: false,
    altKey: false,
    shiftKey: false,
    defaultPrevented: false,
    isComposing: false,
    lastPointerInHistory: true,
    focusInEditable: false,
    hasOpenModal: false,
    totalCount: 5,
  };

  assert.equal(shouldHandleSelectAllShortcut({ ...base, focusInEditable: true }), false);
  assert.equal(shouldHandleSelectAllShortcut({ ...base, hasOpenModal: true }), false);
  assert.equal(shouldHandleSelectAllShortcut({ ...base, lastPointerInHistory: false }), false);
  assert.equal(shouldHandleSelectAllShortcut({ ...base, isComposing: true }), false);
  assert.equal(shouldHandleSelectAllShortcut({ ...base, defaultPrevented: true }), false);
  assert.equal(shouldHandleSelectAllShortcut({ ...base, altKey: true }), false);
  assert.equal(shouldHandleSelectAllShortcut({ ...base, shiftKey: true }), false);
  assert.equal(shouldHandleSelectAllShortcut({ ...base, metaKey: false, ctrlKey: false }), false);
  assert.equal(shouldHandleSelectAllShortcut({ ...base, metaKey: true, ctrlKey: true }), false);
  assert.equal(shouldHandleSelectAllShortcut({ ...base, key: "c" }), false);
  assert.equal(shouldHandleSelectAllShortcut({ ...base, totalCount: 0 }), false);
});

test("extractMessagePlainText extracts plain text from string, text field, and multi-segment messages", () => {
  assert.equal(extractMessagePlainText(null), "");
  assert.equal(extractMessagePlainText(undefined), "");
  assert.equal(extractMessagePlainText("  hello world  "), "hello world");
  assert.equal(extractMessagePlainText({ text: "  plain user message  " }), "plain user message");

  // Multi-segment assistant turn: extracts only text segments and avoids duplicating msg.text
  const assistantTurn = {
    text: "duplicate summary text",
    segments: [
      { kind: "thinking", text: "internal reasoning" },
      { kind: "text", text: "  First paragraph  " },
      { kind: "tools", summary: "Read 2 files", items: ["a.ts", "b.ts"] },
      { kind: "event", label: "Completed", detail: "ok" },
      { kind: "task", taskId: "t1", title: "npm test", status: "done", output: "ok" },
      { kind: "text", text: "   " },
      { kind: "text", text: "Second paragraph" },
    ],
  };
  assert.equal(extractMessagePlainText(assistantTurn), "First paragraph\n\nSecond paragraph");

  // Tool-only segments fall back to msg.text
  assert.equal(
    extractMessagePlainText({
      text: "Fallback summary",
      segments: [{ kind: "tools", summary: "Ran command", items: ["ls"] }],
    }),
    "Fallback summary",
  );
});

// ---------------------------------------------------------------------------
// Lightweight DOM mocks for attachLongSelection controller tests
// ---------------------------------------------------------------------------

function createMockElement({
  tag = "div",
  attrs = {},
  selectors = [],
  text = "",
  isContentEditable = false,
  childCount = 1,
} = {}) {
  const children = [];
  let blurred = false;

  const el = {
    tag,
    attrs: { ...attrs },
    selectors: new Set(selectors),
    isConnected: true,
    isContentEditable,
    parentElement: null,
    children,
    childNodes: {
      get length() {
        return children.length > 0 ? children.length : childCount;
      },
    },
    textContent: text,
    get blurred() {
      return blurred;
    },
    blur() {
      blurred = true;
    },
    appendChild(child) {
      child.parentElement = el;
      children.push(child);
      return child;
    },
    removeChild(child) {
      const idx = children.indexOf(child);
      if (idx >= 0) {
        children.splice(idx, 1);
        child.parentElement = null;
      }
    },
    contains(node) {
      let cur = node;
      while (cur) {
        if (cur === el) return true;
        cur = cur.parentElement ?? null;
      }
      return false;
    },
    getAttribute(name) {
      return Object.prototype.hasOwnProperty.call(el.attrs, name) ? el.attrs[name] : null;
    },
    matchesSelector(selector) {
      const parts = selector.split(",").map((s) => s.trim());
      for (const part of parts) {
        if (el.selectors.has(part)) return true;
        if (part === el.tag) return true;
        const attrOnly = /^\[([^\]=]+)\]$/.exec(part);
        if (attrOnly && el.getAttribute(attrOnly[1]) !== null) return true;
        const attrEq = /^\[([^\]=]+)="([^"]*)"\]$/.exec(part);
        if (attrEq && el.getAttribute(attrEq[1]) === attrEq[2]) return true;
      }
      return false;
    },
    closest(selector) {
      let cur = el;
      while (cur) {
        if (cur.matchesSelector?.(selector)) return cur;
        cur = cur.parentElement ?? null;
      }
      return null;
    },
    querySelector(selector) {
      const queue = [...children];
      while (queue.length > 0) {
        const next = queue.shift();
        if (next.matchesSelector?.(selector)) return next;
        if (next.children?.length) queue.push(...next.children);
      }
      return null;
    },
    querySelectorAll(selector) {
      const results = [];
      const walk = (node) => {
        for (const child of node.children ?? []) {
          if (child.matchesSelector?.(selector)) results.push(child);
          walk(child);
        }
      };
      walk(el);
      return results;
    },
  };

  return el;
}

function createMockDocument() {
  const listeners = [];
  const root = createMockElement({ tag: "html" });
  const body = createMockElement({ tag: "body" });
  root.appendChild(body);

  let selection = {
    isCollapsed: true,
    anchorNode: null,
    focusNode: null,
    rangeCount: 0,
    ranges: [],
    getRangeAt(index) {
      return this.ranges[index];
    },
    removeAllRanges() {
      this.ranges = [];
      this.rangeCount = 0;
      this.isCollapsed = true;
      this.anchorNode = null;
      this.focusNode = null;
    },
    addRange(range) {
      this.ranges = [range];
      this.rangeCount = 1;
      this.isCollapsed = false;
      this.anchorNode = range.startContainer;
      this.focusNode = range.endContainer;
    },
  };

  const doc = {
    root,
    body,
    activeElement: body,
    listeners,
    getSelection() {
      return selection;
    },
    setSelectionState(next) {
      selection = { ...selection, ...next };
    },
    createRange() {
      return {
        startContainer: null,
        startOffset: 0,
        endContainer: null,
        endOffset: 0,
        setStart(node, offset) {
          this.startContainer = node;
          this.startOffset = offset;
        },
        setEnd(node, offset) {
          this.endContainer = node;
          this.endOffset = offset;
        },
        toString() {
          return `${this.startContainer?.textContent ?? ""}:${this.startOffset}-${this.endOffset}`;
        },
      };
    },
    querySelectorAll(selector) {
      return root.querySelectorAll(selector);
    },
    addEventListener(type, listener, options) {
      const capture = Boolean(typeof options === "boolean" ? options : options?.capture);
      listeners.push({ type, listener, capture });
    },
    removeEventListener(type, listener, options) {
      const capture = Boolean(typeof options === "boolean" ? options : options?.capture);
      const idx = listeners.findIndex(
        (l) => l.type === type && l.listener === listener && l.capture === capture,
      );
      if (idx >= 0) listeners.splice(idx, 1);
    },
    dispatch(type, event = {}, capture = false) {
      const snapshot = listeners.filter((l) => l.type === type && l.capture === capture);
      for (const entry of snapshot) {
        entry.listener(event);
      }
    },
  };

  return doc;
}

function createMockWindow() {
  let nextRafId = 1;
  const rafQueue = new Map();
  let clock = 1000;
  return {
    rafQueue,
    advanceTime(ms) {
      clock += ms;
    },
    performance: {
      now: () => clock,
    },
    requestAnimationFrame(cb) {
      const id = nextRafId++;
      rafQueue.set(id, cb);
      return id;
    },
    cancelAnimationFrame(id) {
      rafQueue.delete(id);
    },
    flushNextFrame() {
      const entries = [...rafQueue.entries()];
      rafQueue.clear();
      for (const [, cb] of entries) cb();
    },
  };
}

function mountTurn(container, index, text = `turn ${index}`) {
  const row = createMockElement({
    tag: "article",
    attrs: { [DEFAULT_TURN_INDEX_ATTR]: String(index) },
    text,
    childCount: 2,
  });
  const textNode = { parentElement: row, textContent: text };
  container.appendChild(row);
  return { row, textNode };
}

test("attachLongSelection pins selection endpoints on selectionchange and unpins when collapsed or outside", () => {
  const doc = createMockDocument();
  const win = createMockWindow();
  const container = createMockElement({ tag: "div" });
  doc.body.appendChild(container);

  const t1 = mountTurn(container, 1, "one");
  const t5 = mountTurn(container, 5, "five");
  const outside = createMockElement({ tag: "div", text: "outside" });
  doc.body.appendChild(outside);

  const pinUpdates = [];
  const controller = attachLongSelection({
    getContainer: () => container,
    getTotalCount: () => 10,
    getPlainText: (i) => `model-${i}`,
    onPinnedChange: (set) => pinUpdates.push([...set].sort((a, b) => a - b)),
    doc,
    win,
  });

  // Backward selection from turn 5 to turn 1
  doc.setSelectionState({
    isCollapsed: false,
    anchorNode: t5.textNode,
    focusNode: t1.textNode,
  });
  doc.dispatch("selectionchange");
  assert.deepEqual(pinUpdates, [[1, 5]]);

  // Duplicate event with same endpoints does not re-emit
  doc.dispatch("selectionchange");
  assert.deepEqual(pinUpdates, [[1, 5]]);

  // Selection moves outside container -> clears pin
  doc.setSelectionState({
    isCollapsed: false,
    anchorNode: outside,
    focusNode: outside,
  });
  doc.dispatch("selectionchange");
  assert.deepEqual(pinUpdates, [[1, 5], []]);

  controller.dispose();
});

test("attachLongSelection intercepts copy only when middle turns are unmounted and lets native copy run when all mounted", () => {
  const doc = createMockDocument();
  const win = createMockWindow();
  const container = createMockElement({ tag: "div" });
  doc.body.appendChild(container);

  const t0 = mountTurn(container, 0, "turn-0");
  const t1 = mountTurn(container, 1, "turn-1");
  const t2 = mountTurn(container, 2, "turn-2");

  const controller = attachLongSelection({
    getContainer: () => container,
    getTotalCount: () => 5,
    getPlainText: (i) => `plain-turn-${i}`,
    onPinnedChange: () => {},
    readRangeText: (range) => {
      if (range.startContainer === t0.textNode) return "partial-start-0";
      if (range.endContainer === t2.textNode) return "partial-end-2";
      return "";
    },
    doc,
    win,
  });

  // Case 1: 0, 1, 2 all mounted -> allow native rich-text copy
  doc.setSelectionState({
    isCollapsed: false,
    anchorNode: t0.textNode,
    focusNode: t2.textNode,
    rangeCount: 1,
    ranges: [
      {
        startContainer: t0.textNode,
        startOffset: 2,
        endContainer: t2.textNode,
        endOffset: 4,
      },
    ],
  });

  let prevented = false;
  const clipboard = {};
  doc.dispatch("copy", {
    clipboardData: { setData: (fmt, data) => (clipboard[fmt] = data) },
    preventDefault: () => {
      prevented = true;
    },
  });
  assert.equal(prevented, false);
  assert.equal(clipboard["text/plain"], undefined);

  // Case 2: unmount middle turn 1 -> assemble edge selections + model middle plain text
  container.removeChild(t1.row);
  doc.dispatch("copy", {
    clipboardData: { setData: (fmt, data) => (clipboard[fmt] = data) },
    preventDefault: () => {
      prevented = true;
    },
  });
  assert.equal(prevented, true);
  assert.equal(clipboard["text/plain"], "partial-start-0\n\nplain-turn-1\n\npartial-end-2");

  controller.dispose();
});

test("attachLongSelection handles Cmd+A in history, waits for endpoint mount across frames, and cancels stale requests", async () => {
  const doc = createMockDocument();
  const win = createMockWindow();
  const container = createMockElement({ tag: "div" });
  doc.body.appendChild(container);

  const composer = createMockElement({ tag: "textarea" });
  doc.body.appendChild(composer);
  doc.activeElement = composer;

  let totalCount = 50;
  const endpointCalls = [];

  const controller = attachLongSelection({
    getContainer: () => container,
    getTotalCount: () => totalCount,
    getPlainText: (i) => `turn-${i}`,
    onPinnedChange: () => {},
    onPinEndpoints: (eps) => endpointCalls.push([...eps]),
    doc,
    win,
  });

  // Focus is currently inside textarea -> Cmd+A must NOT be intercepted
  let prevented = false;
  doc.dispatch("pointerdown", { target: container }, true);
  doc.dispatch("keydown", {
    key: "a",
    metaKey: true,
    preventDefault: () => {
      prevented = true;
    },
  });
  assert.equal(prevented, false);
  assert.equal(endpointCalls.length, 0);

  // Move focus to non-editable button outside container; click history region -> Cmd+A intercepts
  const externalBtn = createMockElement({ tag: "button" });
  doc.body.appendChild(externalBtn);
  doc.activeElement = externalBtn;
  doc.dispatch("pointerdown", { target: container }, true);

  doc.dispatch("keydown", {
    key: "a",
    metaKey: true,
    preventDefault: () => {
      prevented = true;
    },
  });
  assert.equal(prevented, true);
  assert.deepEqual(endpointCalls, [[0, 49]]);

  // Wait microtask: endpoints not mounted yet -> scheduled on rAF
  await Promise.resolve();
  assert.equal(doc.getSelection().rangeCount, 0);

  // Simulate virtual list mounting turn 0 and turn 49 before next animation frame
  const first = mountTurn(container, 0, "first");
  const last = mountTurn(container, 49, "last");
  win.flushNextFrame();

  const sel = doc.getSelection();
  assert.equal(sel.rangeCount, 1);
  assert.equal(sel.getRangeAt(0).startContainer, first.row);
  assert.equal(sel.getRangeAt(0).startOffset, 0);
  assert.equal(sel.getRangeAt(0).endContainer, last.row);
  assert.equal(sel.getRangeAt(0).endOffset, last.row.childNodes.length);
  assert.equal(externalBtn.blurred, true);

  // Trigger a second Cmd+A, then mutate totalCount before mount -> stale request must be ignored
  sel.removeAllRanges();
  container.removeChild(last.row);
  doc.dispatch("keydown", {
    key: "a",
    metaKey: true,
    preventDefault: () => {},
  });
  totalCount = 51;
  await Promise.resolve();
  mountTurn(container, 49, "stale-last");
  win.flushNextFrame();
  assert.equal(doc.getSelection().rangeCount, 0);

  controller.dispose();
});

test("attachLongSelection does not hijack Cmd+A when a modal dialog is open and dispose removes all listeners", () => {
  const doc = createMockDocument();
  const win = createMockWindow();
  const container = createMockElement({ tag: "div" });
  const modal = createMockElement({
    tag: "div",
    attrs: { role: "dialog", "aria-modal": "true" },
    selectors: ['[role="dialog"][aria-modal="true"]'],
  });
  doc.body.appendChild(container);
  doc.body.appendChild(modal);

  const controller = attachLongSelection({
    getContainer: () => container,
    getTotalCount: () => 8,
    getPlainText: (i) => `turn-${i}`,
    onPinnedChange: () => {},
    doc,
    win,
  });

  // 5 listeners attached: selectionchange, copy, keydown, pointerdown (capture), focusin
  assert.equal(doc.listeners.length, 5);

  doc.dispatch("pointerdown", { target: container }, true);
  let prevented = false;
  doc.dispatch("keydown", {
    key: "a",
    metaKey: true,
    preventDefault: () => {
      prevented = true;
    },
  });
  assert.equal(prevented, false);

  // Also test dialog[open] detection
  doc.body.removeChild(modal);
  const topDialog = createMockElement({
    tag: "dialog",
    attrs: { open: "" },
    selectors: ["dialog[open]"],
  });
  doc.body.appendChild(topDialog);
  doc.dispatch("keydown", {
    key: "a",
    metaKey: true,
    preventDefault: () => {
      prevented = true;
    },
  });
  assert.equal(prevented, false);

  // dispose() removes every single listener and is idempotent
  controller.dispose();
  assert.equal(doc.listeners.length, 0);
  controller.dispose();
  assert.equal(doc.listeners.length, 0);
});

test("attachLongSelection ignores Cmd+A on contenteditable focus, IME keyCode 229, interactive clicks, and stale focus", () => {
  const doc = createMockDocument();
  const win = createMockWindow();
  const container = createMockElement({ tag: "div" });
  const copyBtn = createMockElement({ tag: "button" });
  const editable = createMockElement({
    tag: "div",
    attrs: { contenteditable: "true" },
    selectors: ['[contenteditable="true"]'],
    isContentEditable: true,
  });
  const sidebar = createMockElement({ tag: "aside" });
  container.appendChild(copyBtn);
  doc.body.appendChild(container);
  doc.body.appendChild(editable);
  doc.body.appendChild(sidebar);

  const pinEndpoints = [];
  const controller = attachLongSelection({
    getContainer: () => container,
    getTotalCount: () => 6,
    getPlainText: (i) => `turn-${i}`,
    onPinnedChange: () => {},
    onPinEndpoints: (eps) => pinEndpoints.push([...eps]),
    doc,
    win,
  });

  // 1. Clicking a button inside history does not arm Cmd+A
  doc.dispatch("pointerdown", { target: copyBtn }, true);
  doc.dispatch("keydown", { key: "a", metaKey: true, preventDefault: () => {} });
  assert.equal(pinEndpoints.length, 0);

  // 2. Clicking outside history (sidebar) does not arm Cmd+A
  doc.dispatch("pointerdown", { target: sidebar }, true);
  doc.dispatch("keydown", { key: "a", metaKey: true, preventDefault: () => {} });
  assert.equal(pinEndpoints.length, 0);

  // 3. Clicking history while focus is in contenteditable yields to editor
  doc.activeElement = editable;
  doc.dispatch("pointerdown", { target: container }, true);
  doc.dispatch("keydown", { key: "a", metaKey: true, preventDefault: () => {} });
  assert.equal(pinEndpoints.length, 0);

  // 4. IME composition (keyCode 229) yields even when focus is on body
  doc.activeElement = doc.body;
  doc.dispatch("pointerdown", { target: container }, true);
  doc.dispatch("keydown", { key: "a", metaKey: true, keyCode: 229, preventDefault: () => {} });
  assert.equal(pinEndpoints.length, 0);

  // 5. Keyboard focus move > 300ms after pointerdown clears history arming
  win.advanceTime(400);
  doc.dispatch("focusin", { target: sidebar });
  doc.dispatch("keydown", { key: "a", metaKey: true, preventDefault: () => {} });
  assert.equal(pinEndpoints.length, 0);

  controller.dispose();
});

test("attachLongSelection cancels superseded pending wait on consecutive Cmd+A presses", async () => {
  const doc = createMockDocument();
  const win = createMockWindow();
  const container = createMockElement({ tag: "div" });
  doc.body.appendChild(container);

  let totalCount = 20;
  const endpointCalls = [];

  const controller = attachLongSelection({
    getContainer: () => container,
    getTotalCount: () => totalCount,
    getPlainText: (i) => `turn-${i}`,
    onPinnedChange: () => {},
    onPinEndpoints: (eps) => endpointCalls.push([...eps]),
    doc,
    win,
  });

  doc.dispatch("pointerdown", { target: container }, true);

  // First Cmd+A when totalCount === 20
  doc.dispatch("keydown", { key: "a", metaKey: true, preventDefault: () => {} });
  await Promise.resolve();
  assert.equal(win.rafQueue.size, 1);

  // Second Cmd+A after list grows to 25 cancels the first rAF and waits for [0, 24]
  totalCount = 25;
  doc.dispatch("keydown", { key: "a", metaKey: true, preventDefault: () => {} });
  assert.equal(win.rafQueue.size, 0); // first rAF cancelled immediately
  await Promise.resolve();
  assert.equal(win.rafQueue.size, 1);

  const first = mountTurn(container, 0, "first");
  const last24 = mountTurn(container, 24, "last-24");
  win.flushNextFrame();

  const sel = doc.getSelection();
  assert.equal(sel.rangeCount, 1);
  assert.equal(sel.getRangeAt(0).startContainer, first.row);
  assert.equal(sel.getRangeAt(0).endContainer, last24.row);
  assert.deepEqual(endpointCalls, [[0, 19], [0, 24]]);

  controller.dispose();
});

test("attachLongSelection uses a single querySelectorAll scan on copy for large ranges (O(M) not O(N))", () => {
  const doc = createMockDocument();
  const win = createMockWindow();
  const container = createMockElement({ tag: "div" });
  doc.body.appendChild(container);

  const t0 = mountTurn(container, 0, "first");
  const t1999 = mountTurn(container, 1999, "last");

  let querySelectorCalls = 0;
  let querySelectorAllCalls = 0;
  const origQS = container.querySelector;
  const origQSA = container.querySelectorAll;
  container.querySelector = (...args) => {
    querySelectorCalls += 1;
    return origQS(...args);
  };
  container.querySelectorAll = (...args) => {
    querySelectorAllCalls += 1;
    return origQSA(...args);
  };

  const controller = attachLongSelection({
    getContainer: () => container,
    getTotalCount: () => 2000,
    getPlainText: (i) => (i === 500 ? "middle-500" : ""),
    onPinnedChange: () => {},
    readRangeText: (range) => {
      if (range.startContainer === t0.textNode) return "head-0";
      if (range.endContainer === t1999.textNode) return "tail-1999";
      return "";
    },
    doc,
    win,
  });

  doc.setSelectionState({
    isCollapsed: false,
    anchorNode: t0.textNode,
    focusNode: t1999.textNode,
    rangeCount: 1,
    ranges: [
      {
        startContainer: t0.textNode,
        startOffset: 0,
        endContainer: t1999.textNode,
        endOffset: 4,
      },
    ],
  });

  const clipboard = {};
  let prevented = false;
  doc.dispatch("copy", {
    clipboardData: { setData: (fmt, data) => (clipboard[fmt] = data) },
    preventDefault: () => {
      prevented = true;
    },
  });

  assert.equal(prevented, true);
  assert.equal(querySelectorCalls, 0);
  assert.equal(querySelectorAllCalls, 1);
  assert.equal(clipboard["text/plain"], "head-0\n\nmiddle-500\n\ntail-1999");

  controller.dispose();
});

test("attachLongSelection releases orphan pins when Cmd+A aborts on count change, timeout, or disconnect", async () => {
  const doc = createMockDocument();
  const win = createMockWindow();
  const container = createMockElement({ tag: "div" });
  doc.body.appendChild(container);

  let totalCount = 30;
  const pinHistory = [];

  const controller = attachLongSelection({
    getContainer: () => container,
    getTotalCount: () => totalCount,
    getPlainText: (i) => `turn-${i}`,
    onPinnedChange: (set) => pinHistory.push([...set].sort((a, b) => a - b)),
    doc,
    win,
  });

  doc.dispatch("pointerdown", { target: container }, true);

  // Case 1: totalCount changes before endpoints mount -> orphan pins cleared
  doc.dispatch("keydown", { key: "a", metaKey: true, preventDefault: () => {} });
  assert.deepEqual(pinHistory.at(-1), [0, 29]);
  totalCount = 31;
  await Promise.resolve();
  assert.deepEqual(pinHistory.at(-1), []);

  // Case 2: endpoints never mount within double-rAF budget -> orphan pins cleared
  doc.dispatch("keydown", { key: "a", metaKey: true, preventDefault: () => {} });
  assert.deepEqual(pinHistory.at(-1), [0, 30]);
  await Promise.resolve(); // schedules rAF #1
  win.flushNextFrame(); // rAF #1 -> schedules rAF #2
  win.flushNextFrame(); // rAF #2 exhausted -> clears orphan pin
  assert.deepEqual(pinHistory.at(-1), []);

  // Case 3: container disconnects while waiting -> orphan pins cleared
  doc.dispatch("keydown", { key: "a", metaKey: true, preventDefault: () => {} });
  assert.deepEqual(pinHistory.at(-1), [0, 30]);
  container.isConnected = false;
  await Promise.resolve();
  assert.deepEqual(pinHistory.at(-1), []);

  controller.dispose();
});

test("attachLongSelection handles non-monotonic DOM order (startIdx > endIdx) safely on copy", () => {
  const doc = createMockDocument();
  const win = createMockWindow();
  const container = createMockElement({ tag: "div" });
  doc.body.appendChild(container);

  // Mount turn 4 before turn 1 in DOM order
  const t4 = mountTurn(container, 4, "turn-4");
  const t1 = mountTurn(container, 1, "turn-1");

  const rangePairs = [];
  const controller = attachLongSelection({
    getContainer: () => container,
    getTotalCount: () => 6,
    getPlainText: (i) => `model-${i}`,
    onPinnedChange: () => {},
    readRangeText: (range) => {
      rangePairs.push({ start: range.startContainer, end: range.endContainer });
      if (range.startContainer === t4.textNode) {
        assert.equal(range.endContainer, t4.row);
        return "edge-4";
      }
      if (range.endContainer === t1.textNode) {
        assert.equal(range.startContainer, t1.row);
        return "edge-1";
      }
      return "";
    },
    doc,
    win,
  });

  doc.setSelectionState({
    isCollapsed: false,
    anchorNode: t4.textNode,
    focusNode: t1.textNode,
    rangeCount: 1,
    ranges: [
      {
        startContainer: t4.textNode,
        startOffset: 1,
        endContainer: t1.textNode,
        endOffset: 3,
      },
    ],
  });

  const clipboard = {};
  let prevented = false;
  doc.dispatch("copy", {
    clipboardData: { setData: (fmt, data) => (clipboard[fmt] = data) },
    preventDefault: () => {
      prevented = true;
    },
  });

  assert.equal(prevented, true);
  assert.equal(rangePairs.length, 2);
  // assembleCrossVirtualCopyText normalizes [4, 1] -> [1, 4] and swaps edge texts accordingly
  assert.equal(clipboard["text/plain"], "edge-1\n\nmodel-2\n\nmodel-3\n\nedge-4");

  controller.dispose();
});


