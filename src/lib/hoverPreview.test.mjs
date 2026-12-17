import assert from "node:assert/strict";
import test from "node:test";
import {
  bindHoverPreviewDismiss,
  createHoverPreviewController,
  isHoverAnchorAlive,
  shouldDismissOnScroll,
} from "./hoverPreview.ts";

function createFakeTimers() {
  let nextId = 1;
  const pending = new Map();
  return {
    setTimeout(fn, _ms) {
      const id = nextId++;
      pending.set(id, fn);
      return id;
    },
    clearTimeout(id) {
      pending.delete(id);
    },
    flushAll() {
      for (const [id, fn] of [...pending.entries()]) {
        pending.delete(id);
        fn();
      }
    },
    count() {
      return pending.size;
    },
  };
}

function createFakeTarget(extra = {}) {
  const listeners = new Map();
  return Object.assign(
    {
      addEventListener(type, fn, opts) {
        const capture = typeof opts === "boolean" ? opts : Boolean(opts?.capture);
        const key = `${type}:${capture}`;
        if (!listeners.has(key)) listeners.set(key, new Set());
        listeners.get(key).add(fn);
      },
      removeEventListener(type, fn, opts) {
        const capture = typeof opts === "boolean" ? opts : Boolean(opts?.capture);
        const key = `${type}:${capture}`;
        listeners.get(key)?.delete(fn);
      },
      dispatch(type, event = {}, capture = false) {
        const key = `${type}:${capture}`;
        for (const fn of [...(listeners.get(key) ?? [])]) {
          fn(event);
        }
      },
      listenerCount() {
        let total = 0;
        for (const set of listeners.values()) total += set.size;
        return total;
      },
    },
    extra,
  );
}

test("isHoverAnchorAlive and syncLiveness dismiss previews when anchor disconnects or item disappears", () => {
  const anchor = { isConnected: true };
  let active = null;
  const ctrl = createHoverPreviewController({ onChange: (v) => { active = v; } });

  assert.equal(isHoverAnchorAlive(null), false);
  assert.equal(isHoverAnchorAlive({ isConnected: false }), false);
  assert.equal(isHoverAnchorAlive(anchor), true);

  ctrl.show({ id: "img-1", anchor });
  assert.equal(active?.id, "img-1");

  // Still connected and present -> kept
  assert.equal(ctrl.syncLiveness((item) => item.id === "img-1"), false);
  assert.equal(active?.id, "img-1");

  // Removed from list (e.g. sent message cleared images) -> dismissed
  assert.equal(ctrl.syncLiveness((item) => item.id === "img-2"), true);
  assert.equal(active, null);

  // Re-show and disconnect DOM node (e.g. editor replaceChildren / Backspace) -> dismissed
  ctrl.show({ id: "img-1", anchor });
  assert.equal(active?.id, "img-1");
  anchor.isConnected = false;
  assert.equal(ctrl.syncLiveness(() => true), true);
  assert.equal(active, null);

  // Showing on an already-disconnected anchor is rejected cleanly
  ctrl.show({ id: "img-1", anchor });
  assert.equal(active, null);
});

test("pending show/hide timers are cancelled on clear, dispose, liveness failure, and mismatched leave", () => {
  const timers = createFakeTimers();
  const anchorA = { isConnected: true };
  const anchorB = { isConnected: true };
  let active = null;
  const ctrl = createHoverPreviewController({
    onChange: (v) => { active = v; },
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
  });

  // Pending show cancelled by clear() (e.g. sending before delay fires)
  ctrl.show({ id: "a", anchor: anchorA }, 120);
  assert.equal(ctrl.hasPendingTimer(), true);
  ctrl.clear();
  assert.equal(ctrl.hasPendingTimer(), false);
  assert.equal(timers.count(), 0);
  timers.flushAll();
  assert.equal(active, null);

  // Pending show cancelled when anchor disconnects before timer fires
  ctrl.show({ id: "a", anchor: anchorA }, 120);
  anchorA.isConnected = false;
  assert.equal(ctrl.syncLiveness(() => true), true);
  assert.equal(timers.count(), 0);
  timers.flushAll();
  assert.equal(active, null);

  // Moving from chip A to chip B: stale mouseleave on A does not dismiss B
  anchorA.isConnected = true;
  ctrl.show({ id: "a", anchor: anchorA });
  ctrl.show({ id: "b", anchor: anchorB });
  ctrl.hide((cur) => cur.id === "a");
  assert.equal(active?.id, "b");

  // Delayed hide cancelled when re-hovering B
  ctrl.hide((cur) => cur.id === "b", 100);
  assert.equal(ctrl.hasPendingTimer(), true);
  ctrl.show({ id: "b", anchor: anchorB });
  assert.equal(ctrl.hasPendingTimer(), false);
  timers.flushAll();
  assert.equal(active?.id, "b");

  // dispose() clears state and timers
  ctrl.hide(undefined, 100);
  ctrl.dispose();
  assert.equal(active, null);
  assert.equal(timers.count(), 0);
});

test("shouldDismissOnScroll dismisses ancestor/document scroll or detached anchor, ignoring sibling scroll", () => {
  const anchor = { isConnected: true };
  const ancestor = { contains: (node) => node === anchor };
  const siblingChatList = { contains: () => false };

  assert.equal(shouldDismissOnScroll(ancestor, anchor), true);
  assert.equal(shouldDismissOnScroll(anchor, anchor), true);
  assert.equal(shouldDismissOnScroll(siblingChatList, anchor), false);

  anchor.isConnected = false;
  assert.equal(shouldDismissOnScroll(siblingChatList, anchor), true);
});

test("bindHoverPreviewDismiss dismisses on Escape, pointerdown, blur, visibilitychange, document leave, resize, ancestor scroll and cleans up", () => {
  const win = createFakeTarget();
  const docEl = createFakeTarget();
  const doc = createFakeTarget({ hidden: false, documentElement: docEl });
  const anchor = { isConnected: true };
  const ancestor = { contains: (node) => node === anchor };
  const sibling = { contains: () => false };
  let dismissCount = 0;

  const unbind = bindHoverPreviewDismiss({
    windowObj: win,
    documentObj: doc,
    getAnchor: () => anchor,
    onDismiss: () => { dismissCount++; },
  });

  // Non-Escape key does not dismiss
  doc.dispatch("keydown", { key: "Enter" }, true);
  assert.equal(dismissCount, 0);

  // Escape dismisses passively without requiring preventDefault
  let prevented = false;
  doc.dispatch("keydown", { key: "Escape", preventDefault: () => { prevented = true; } }, true);
  assert.equal(dismissCount, 1);
  assert.equal(prevented, false);

  // Pointerdown (capture) dismisses
  doc.dispatch("pointerdown", {}, true);
  assert.equal(dismissCount, 2);

  // Sibling scroll ignored; ancestor scroll dismisses
  win.dispatch("scroll", { target: sibling }, true);
  assert.equal(dismissCount, 2);
  win.dispatch("scroll", { target: ancestor }, true);
  assert.equal(dismissCount, 3);

  // Window blur, resize, document leave, and tab hidden dismiss
  win.dispatch("blur", {}, false);
  assert.equal(dismissCount, 4);
  win.dispatch("resize", {}, false);
  assert.equal(dismissCount, 5);
  docEl.dispatch("mouseleave", {}, false);
  assert.equal(dismissCount, 6);
  doc.hidden = true;
  doc.dispatch("visibilitychange", {}, false);
  assert.equal(dismissCount, 7);

  // Unbind removes all listeners cleanly
  unbind();
  assert.equal(win.listenerCount(), 0);
  assert.equal(doc.listenerCount(), 0);
  assert.equal(docEl.listenerCount(), 0);
});
