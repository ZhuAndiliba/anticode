import assert from "node:assert/strict";
import test from "node:test";
import { isTopmostModal } from "./overlayFocus.ts";
import {
  beginCloseSubagentLayer,
  createSubagentLayerState,
  finishCloseSubagentLayer,
  getActiveSubagent,
  isSubagentLayerOpen,
  openSubagentLayer,
  prefersReducedMotion,
  resolveSubagentStatusText,
  resolveSubagentStatusTone,
  shouldCloseSubagentOnEscape,
  syncSubagentLayerItem,
} from "./subagentLayer.ts";

function makeElement({
  tagName = "DIV",
  type = "",
  value = "",
  textContent = "",
  isContentEditable = false,
  isConnected = true,
  hidden = false,
  attrs = {},
  closestMatches = [],
} = {}) {
  return {
    tagName,
    type,
    value,
    textContent,
    isContentEditable,
    isConnected,
    hidden,
    getAttribute: (name) => (name in attrs ? attrs[name] : null),
    closest: (selector) => {
      for (const token of closestMatches) {
        if (selector.includes(token)) return { matched: token };
      }
      return null;
    },
  };
}

function makeDoc({ openDialogs = [], ariaModals = [], menus = [], activeElement = null } = {}) {
  return {
    activeElement,
    querySelectorAll: (selector) => {
      if (selector === "dialog[open]") return openDialogs;
      if (selector === '[role="dialog"][aria-modal="true"]') return ariaModals;
      if (selector === '[role="menu"]') return menus;
      if (selector.includes("dialog[open]") && selector.includes("aria-modal")) {
        return [...openDialogs, ...ariaModals];
      }
      return [];
    },
  };
}

function makeLayerContainer(doc) {
  return {
    isConnected: true,
    ownerDocument: doc,
    closest: () => null,
  };
}

test("single-layer state opens, replaces in-place without stacking, and updates same-id in place", () => {
  const s0 = createSubagentLayerState();
  assert.equal(s0.entry, null);
  assert.equal(isSubagentLayerOpen(s0), false);
  assert.equal(getActiveSubagent(s0), null);

  // Open first subagent A
  const agentA1 = { id: "agent-a", title: "Analyze auth flow", status: "running" };
  const s1 = openSubagentLayer(s0, agentA1);
  assert.equal(isSubagentLayerOpen(s1), true);
  assert.equal(getActiveSubagent(s1), agentA1);
  assert.equal(s1.entry?.key, 1);
  assert.equal(s1.entry?.leaving, false);

  // Same reference is strictly idempotent
  assert.equal(openSubagentLayer(s1, agentA1), s1);

  // Same id with refreshed streaming data updates item WITHOUT bumping key (no re-mount / no scroll loss)
  const agentA2 = { id: "agent-a", title: "Analyze auth flow", status: "done", duration: "4.2s" };
  const s2 = openSubagentLayer(s1, agentA2);
  assert.equal(s2.entry?.key, 1);
  assert.equal(s2.entry?.item, agentA2);
  assert.equal(s2.entry?.leaving, false);

  // Opening a second subagent B while A is open replaces A in-place (never stacks)
  const agentB = { id: "agent-b", title: "Run unit tests", status: "running" };
  const s3 = openSubagentLayer(s2, agentB);
  assert.equal(isSubagentLayerOpen(s3), true);
  assert.equal(s3.entry?.item, agentB);
  assert.equal(s3.entry?.key, 2);
  assert.equal(s3.seq, 2);

  // One close step returns directly to main conversation (no stack to unwind)
  const s4 = beginCloseSubagentLayer(s3);
  assert.equal(isSubagentLayerOpen(s4), false);
  assert.equal(getActiveSubagent(s4), null);
  assert.equal(s4.entry?.leaving, true);
  assert.equal(s4.entry?.key, 2);

  // Repeated close while leaving is idempotent
  assert.equal(beginCloseSubagentLayer(s4), s4);

  const s5 = finishCloseSubagentLayer(s4, 2);
  assert.equal(s5.entry, null);
  assert.equal(isSubagentLayerOpen(s5), false);
});

test("stale leave timer cannot clear a newly re-opened subagent layer", () => {
  const agentA = { id: "a", title: "Task A" };
  const agentB = { id: "b", title: "Task B" };

  let state = openSubagentLayer(createSubagentLayerState(), agentA);
  assert.equal(state.entry?.key, 1);

  // Start closing A (key = 1)
  state = beginCloseSubagentLayer(state);
  assert.equal(state.entry?.leaving, true);

  // Before leave finishes, user opens A again (or B) -> allocates key = 2
  state = openSubagentLayer(state, agentA);
  assert.equal(state.entry?.key, 2);
  assert.equal(state.entry?.leaving, false);

  // Stale timer for key = 1 fires -> must be ignored
  assert.equal(finishCloseSubagentLayer(state, 1), state);
  assert.equal(isSubagentLayerOpen(state), true);

  // Begin close on key = 2, then open B -> key = 3, stale key = 2 ignored
  state = beginCloseSubagentLayer(state);
  state = openSubagentLayer(state, agentB);
  assert.equal(state.entry?.key, 3);
  assert.equal(finishCloseSubagentLayer(state, 2), state);
  assert.equal(getActiveSubagent(state)?.id, "b");

  // syncSubagentLayerItem handles null -> leaving and item -> open
  const leaving = syncSubagentLayerItem(state, null);
  assert.equal(leaving.entry?.leaving, true);
  assert.equal(finishCloseSubagentLayer(leaving, 999), leaving);
  assert.equal(finishCloseSubagentLayer(leaving, 3).entry, null);
});

test("shouldCloseSubagentOnEscape allows plain Escape when open and unobstructed", () => {
  const doc = makeDoc();
  const container = makeLayerContainer(doc);

  assert.equal(
    shouldCloseSubagentOnEscape({
      isOpen: true,
      event: { key: "Escape" },
      activeElement: makeElement({ tagName: "BUTTON" }),
      document: doc,
      container,
    }),
    true,
  );

  // Closed layer never responds
  assert.equal(
    shouldCloseSubagentOnEscape({
      isOpen: false,
      event: { key: "Escape" },
      document: doc,
      container,
    }),
    false,
  );

  // Non-Escape keys or prevented / modifier combos never trigger close
  for (const event of [
    { key: "Enter" },
    { key: "Escape", defaultPrevented: true },
    { key: "Escape", ctrlKey: true },
    { key: "Escape", metaKey: true },
    { key: "Escape", altKey: true },
    { key: "Escape", shiftKey: true },
  ]) {
    assert.equal(
      shouldCloseSubagentOnEscape({ isOpen: true, event, document: doc, container }),
      false,
    );
  }
});

test("shouldCloseSubagentOnEscape respects IME composition", () => {
  const doc = makeDoc();
  const container = makeLayerContainer(doc);

  assert.equal(
    shouldCloseSubagentOnEscape({
      isOpen: true,
      event: { key: "Escape", isComposing: true },
      document: doc,
      container,
    }),
    false,
  );
  assert.equal(
    shouldCloseSubagentOnEscape({
      isOpen: true,
      event: { key: "Escape", keyCode: 229 },
      document: doc,
      container,
    }),
    false,
  );
});

test("shouldCloseSubagentOnEscape blocks when a modal dialog, native <dialog open>, or menu is open", () => {
  const modalNode = makeElement({ tagName: "DIV" });
  const dialogNode = makeElement({ tagName: "DIALOG" });
  const menuNode = makeElement({ tagName: "DIV" });
  const hiddenMenuNode = makeElement({ tagName: "DIV", hidden: true });

  // Open aria-modal dialog blocks Escape even when focus is elsewhere (also verified via overlayFocus.isTopmostModal)
  {
    const doc = makeDoc({ ariaModals: [modalNode] });
    const container = makeLayerContainer(doc);
    assert.equal(isTopmostModal(container), false);
    assert.equal(
      shouldCloseSubagentOnEscape({
        isOpen: true,
        event: { key: "Escape" },
        activeElement: makeElement({ tagName: "BUTTON" }),
        document: doc,
        container,
        isTopmost: isTopmostModal(container),
      }),
      false,
    );
  }

  // Open native <dialog open> blocks Escape
  {
    const doc = makeDoc({ openDialogs: [dialogNode] });
    const container = makeLayerContainer(doc);
    assert.equal(
      shouldCloseSubagentOnEscape({
        isOpen: true,
        event: { key: "Escape" },
        document: doc,
        container,
      }),
      false,
    );
  }

  // Open context menu ([role="menu"]) blocks Escape even if focus hasn't moved inside menu
  {
    const doc = makeDoc({ menus: [menuNode] });
    const container = makeLayerContainer(doc);
    assert.equal(
      shouldCloseSubagentOnEscape({
        isOpen: true,
        event: { key: "Escape" },
        activeElement: makeElement({ tagName: "BUTTON" }),
        document: doc,
        container,
      }),
      false,
    );
  }

  // Hidden / inert menu does NOT block Escape
  {
    const doc = makeDoc({ menus: [hiddenMenuNode] });
    const container = makeLayerContainer(doc);
    assert.equal(
      shouldCloseSubagentOnEscape({
        isOpen: true,
        event: { key: "Escape" },
        activeElement: makeElement({ tagName: "BUTTON" }),
        document: doc,
        container,
      }),
      true,
    );
  }

  // Focus inside non-modal popover role="dialog" or role="listbox" blocks Escape
  for (const roleToken of ['[role="dialog"]', '[role="alertdialog"]', '[role="menu"]', '[role="listbox"]']) {
    const doc = makeDoc();
    const container = makeLayerContainer(doc);
    assert.equal(
      shouldCloseSubagentOnEscape({
        isOpen: true,
        event: { key: "Escape" },
        activeElement: makeElement({ tagName: "BUTTON", closestMatches: [roleToken] }),
        document: doc,
        container,
      }),
      false,
      `focus inside ${roleToken} should block Escape`,
    );
  }
});

test("shouldCloseSubagentOnEscape protects non-empty input/textarea/contenteditable while allowing empty ones", () => {
  const doc = makeDoc();
  const container = makeLayerContainer(doc);

  // Non-empty text input -> blocked
  assert.equal(
    shouldCloseSubagentOnEscape({
      isOpen: true,
      event: { key: "Escape" },
      activeElement: makeElement({ tagName: "INPUT", type: "text", value: "query" }),
      document: doc,
      container,
    }),
    false,
  );

  // Empty text input -> allowed
  assert.equal(
    shouldCloseSubagentOnEscape({
      isOpen: true,
      event: { key: "Escape" },
      activeElement: makeElement({ tagName: "INPUT", type: "text", value: "" }),
      document: doc,
      container,
    }),
    true,
  );

  // Checkbox input (whose DOM .value defaults to "on") -> allowed (not a text input!)
  assert.equal(
    shouldCloseSubagentOnEscape({
      isOpen: true,
      event: { key: "Escape" },
      activeElement: makeElement({ tagName: "INPUT", type: "checkbox", value: "on" }),
      document: doc,
      container,
    }),
    true,
  );

  // Non-empty textarea -> blocked; empty textarea -> allowed
  assert.equal(
    shouldCloseSubagentOnEscape({
      isOpen: true,
      event: { key: "Escape" },
      activeElement: makeElement({ tagName: "TEXTAREA", value: "draft message" }),
      document: doc,
      container,
    }),
    false,
  );
  assert.equal(
    shouldCloseSubagentOnEscape({
      isOpen: true,
      event: { key: "Escape" },
      activeElement: makeElement({ tagName: "TEXTAREA", value: "" }),
      document: doc,
      container,
    }),
    true,
  );

  // Non-empty contenteditable -> blocked
  assert.equal(
    shouldCloseSubagentOnEscape({
      isOpen: true,
      event: { key: "Escape" },
      activeElement: makeElement({ tagName: "DIV", isContentEditable: true, textContent: "hello" }),
      document: doc,
      container,
    }),
    false,
  );

  // Empty or zero-width-space-only contenteditable -> allowed
  assert.equal(
    shouldCloseSubagentOnEscape({
      isOpen: true,
      event: { key: "Escape" },
      activeElement: makeElement({ tagName: "DIV", isContentEditable: true, textContent: "\u200B  " }),
      document: doc,
      container,
    }),
    true,
  );
});

test("status tone, status label mapping, and reduced-motion detection behave consistently", () => {
  assert.equal(resolveSubagentStatusTone("running"), "accent");
  assert.equal(resolveSubagentStatusTone("working"), "accent");
  assert.equal(resolveSubagentStatusTone("done"), "success");
  assert.equal(resolveSubagentStatusTone("completed"), "success");
  assert.equal(resolveSubagentStatusTone("failed"), "danger");
  assert.equal(resolveSubagentStatusTone("error"), "danger");
  assert.equal(resolveSubagentStatusTone("stopping"), "warn");
  assert.equal(resolveSubagentStatusTone("canceled"), "warn");
  assert.equal(resolveSubagentStatusTone("waiting"), "muted");
  assert.equal(resolveSubagentStatusTone(null), "muted");

  const labels = {
    statusRunning: "运行中",
    statusDone: "已完成",
    statusFailed: "执行失败",
    statusCanceled: "已取消",
    statusWaiting: "等待中",
    statusStopping: "正在停止",
    statusKilled: "已结束",
  };
  assert.equal(resolveSubagentStatusText("running", labels), "运行中");
  assert.equal(resolveSubagentStatusText("done", labels), "已完成");
  assert.equal(resolveSubagentStatusText("failed", labels), "执行失败");
  assert.equal(resolveSubagentStatusText("custom_state", labels), "custom_state");
  assert.equal(resolveSubagentStatusText("", labels), null);

  assert.equal(
    prefersReducedMotion(
      { matchMedia: () => ({ matches: true }) },
      { documentElement: { getAttribute: () => null }, querySelector: () => null },
    ),
    true,
  );
  assert.equal(
    prefersReducedMotion(
      { matchMedia: () => ({ matches: false }) },
      { documentElement: { getAttribute: () => "reduced" }, querySelector: () => null },
    ),
    true,
  );
  assert.equal(
    prefersReducedMotion(
      { matchMedia: () => ({ matches: false }) },
      { documentElement: { getAttribute: () => "normal" }, querySelector: () => null },
    ),
    false,
  );
});
