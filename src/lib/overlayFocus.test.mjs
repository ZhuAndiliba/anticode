import assert from "node:assert/strict";
import test from "node:test";
import { restoreOverlayFocus, trapOverlayTab } from "./overlayFocus.ts";

test("closing an overlay restores focus without scrolling, skipping unavailable controls", () => {
  const calls = [];
  const trigger = { isConnected: true, matches: () => false, closest: () => null, focus: (opts) => calls.push(opts) };
  restoreOverlayFocus(trigger);
  restoreOverlayFocus({ ...trigger, isConnected: false });
  restoreOverlayFocus({ ...trigger, matches: () => true });
  restoreOverlayFocus({ ...trigger, closest: () => ({}) });
  restoreOverlayFocus(null);
  assert.deepEqual(calls, [{ preventScroll: true }]);
});

test("Tab wraps within an overlay, skipping hidden and disabled controls", () => {
  const calls = [];
  const target = (name, disabled = false, visible = true) => ({
    isConnected: true, tabIndex: 0, matches: () => disabled, closest: () => null,
    getClientRects: () => visible ? [{}] : [],
    focus: () => calls.push(name),
  });
  const first = target("first");
  const last = target("last");
  let stops = [target("hidden", false, false), first, last, target("disabled", true)];
  const doc = { activeElement: null, defaultView: { getComputedStyle: () => ({ visibility: "visible" }) } };
  const overlay = { ...target("overlay"), querySelectorAll: () => stops, ownerDocument: doc };
  const press = (activeElement, shiftKey = false) => {
    doc.activeElement = activeElement;
    let prevented = false;
    trapOverlayTab({ key: "Tab", shiftKey, preventDefault: () => { prevented = true; } }, overlay);
    return prevented;
  };
  assert.equal(press(overlay), true);
  assert.equal(press(first), false);
  assert.equal(press(last), true);
  assert.equal(press(first, true), true);
  stops = [];
  assert.equal(press(overlay), true);
  assert.deepEqual(calls, ["first", "first", "last", "overlay"]);
});
