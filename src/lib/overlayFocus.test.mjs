import assert from "node:assert/strict";
import test from "node:test";
import { restoreOverlayFocus } from "./overlayFocus.ts";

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
