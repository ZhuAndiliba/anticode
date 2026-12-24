import assert from "node:assert/strict";
import test from "node:test";
import { followDrag } from "./followDrag.ts";

function createFakeEventTarget() {
  const listeners = [];
  return {
    listeners,
    addEventListener(type, listener, options) {
      listeners.push({ type, listener, capture: Boolean(typeof options === "boolean" ? options : options?.capture) });
    },
    removeEventListener(type, listener, options) {
      const capture = Boolean(typeof options === "boolean" ? options : options?.capture);
      const index = listeners.findIndex(
        (entry) => entry.type === type && entry.listener === listener && entry.capture === capture,
      );
      if (index !== -1) listeners.splice(index, 1);
    },
    dispatch(type, event = {}, capture = false) {
      const snapshot = listeners.filter((entry) => entry.type === type && entry.capture === capture);
      for (const entry of snapshot) {
        entry.listener(event);
      }
    },
  };
}

function createFakeBody(initialCursor = "") {
  const classes = new Set();
  return {
    classes,
    classList: {
      add(...tokens) {
        for (const token of tokens) classes.add(token);
      },
      remove(...tokens) {
        for (const token of tokens) classes.delete(token);
      },
    },
    style: {
      cursor: initialCursor,
      userSelect: "",
    },
  };
}

function createFakePointerTarget({ throwOnCapture = false, throwOnRelease = false } = {}) {
  const base = createFakeEventTarget();
  const captured = new Set();
  const captureCalls = [];
  const releaseCalls = [];
  return {
    ...base,
    captured,
    captureCalls,
    releaseCalls,
    setPointerCapture(pointerId) {
      captureCalls.push(pointerId);
      if (throwOnCapture) throw new Error("capture failed");
      captured.add(pointerId);
    },
    hasPointerCapture(pointerId) {
      return captured.has(pointerId);
    },
    releasePointerCapture(pointerId) {
      releaseCalls.push(pointerId);
      if (throwOnRelease) throw new Error("release failed");
      captured.delete(pointerId);
    },
  };
}

test("followDrag tracks pointermove deltas on x/y axes and finishes cleanly on pointerup", () => {
  const win = createFakeEventTarget();
  const target = createFakePointerTarget();
  const body = createFakeBody();
  const moves = [];
  const ends = [];

  followDrag(
    { pointerId: 7, clientX: 100, clientY: 50, buttons: 1, currentTarget: target },
    {
      axis: "x",
      win,
      body,
      onMove: (payload) => moves.push(payload),
      onEnd: (payload) => ends.push(payload),
    },
  );

  // window listeners for pointer events must be registered in capture phase.
  assert.equal(win.listeners.some((l) => l.type === "pointermove" && l.capture === true), true);
  assert.equal(win.listeners.some((l) => l.type === "pointerup" && l.capture === true), true);
  assert.equal(win.listeners.some((l) => l.type === "pointercancel" && l.capture === true), true);
  assert.equal(win.listeners.some((l) => l.type === "blur" && l.capture === false), true);
  assert.equal(target.listeners.some((l) => l.type === "lostpointercapture"), true);
  assert.deepEqual(target.captureCalls, [7]);
  assert.deepEqual([...body.classes].sort(), ["is-resizing", "is-resizing-col"]);

  // Ignore unrelated pointer ids.
  win.dispatch("pointermove", { pointerId: 99, clientX: 999, clientY: 999, buttons: 1 }, true);
  assert.equal(moves.length, 0);

  win.dispatch("pointermove", { pointerId: 7, clientX: 118, clientY: 60, buttons: 1 }, true);
  win.dispatch("pointermove", { pointerId: 7, clientX: 112, clientY: 65, buttons: 1 }, true);

  assert.equal(moves.length, 2);
  assert.equal(moves[0].deltaX, 18);
  assert.equal(moves[0].deltaY, 10);
  assert.equal(moves[0].delta, 18);
  assert.equal(moves[0].totalDelta, 18);
  assert.equal(moves[1].deltaX, -6);
  assert.equal(moves[1].deltaY, 5);
  assert.equal(moves[1].delta, -6);
  assert.equal(moves[1].totalDelta, 12);

  // Unrelated pointerup must not end the drag.
  win.dispatch("pointerup", { pointerId: 99 }, true);
  assert.equal(ends.length, 0);

  win.dispatch("pointerup", { pointerId: 7 }, true);
  assert.equal(ends.length, 1);
  assert.deepEqual(ends[0], {
    reason: "pointerup",
    totalDeltaX: 12,
    totalDeltaY: 15,
    totalDelta: 12,
    clientX: 112,
    clientY: 65,
  });
  assert.equal(win.listeners.length, 0);
  assert.equal(target.listeners.length, 0);
  assert.deepEqual(target.releaseCalls, [7]);
  assert.equal(body.classes.size, 0);
});

test("followDrag tracks y axis and applies/removes is-resizing-row plus custom bodyClass and cursor", () => {
  const win = createFakeEventTarget();
  const target = createFakePointerTarget();
  const body = createFakeBody("default");
  const moves = [];
  const ends = [];

  followDrag(
    { pointerId: 2, clientX: 40, clientY: 200, buttons: 1, currentTarget: target },
    {
      axis: "y",
      cursor: "ns-resize",
      bodyClass: ["custom-drag", "extra-flag"],
      win,
      body,
      onMove: (payload) => moves.push(payload),
      onEnd: (payload) => ends.push(payload),
    },
  );

  assert.deepEqual([...body.classes].sort(), ["custom-drag", "extra-flag", "is-resizing", "is-resizing-row"]);
  assert.equal(body.style.cursor, "ns-resize");

  win.dispatch("pointermove", { pointerId: 2, clientX: 50, clientY: 175, buttons: 1 }, true);
  assert.equal(moves.length, 1);
  assert.equal(moves[0].delta, -25);
  assert.equal(moves[0].totalDelta, -25);

  win.dispatch("pointerup", { pointerId: 2 }, true);
  assert.equal(ends.length, 1);
  assert.equal(ends[0].totalDelta, -25);
  assert.equal(body.classes.size, 0);
  assert.equal(body.style.cursor, "default");
});

test("followDrag immediately ends without sticking when pointermove reports buttons === 0", () => {
  const win = createFakeEventTarget();
  const target = createFakePointerTarget();
  const body = createFakeBody();
  const moves = [];
  const ends = [];

  followDrag(
    { pointerId: 3, clientX: 20, clientY: 20, buttons: 1, currentTarget: target },
    {
      axis: "x",
      win,
      body,
      onMove: (payload) => moves.push(payload),
      onEnd: (payload) => ends.push(payload),
    },
  );

  win.dispatch("pointermove", { pointerId: 3, clientX: 35, clientY: 20, buttons: 1 }, true);
  // Pointer released over an iframe or outside the window; next move arrives with buttons === 0.
  win.dispatch("pointermove", { pointerId: 3, clientX: 80, clientY: 20, buttons: 0 }, true);

  assert.equal(moves.length, 1);
  assert.equal(ends.length, 1);
  assert.equal(ends[0].reason, "buttons-released");
  assert.equal(ends[0].totalDelta, 15);
  assert.equal(win.listeners.length, 0);
  assert.equal(target.listeners.length, 0);
  assert.equal(body.classes.size, 0);
});

test("followDrag aborts cleanly on window blur, pointercancel, and lostpointercapture", () => {
  for (const scenario of [
    {
      name: "blur",
      trigger: ({ win }) => win.dispatch("blur", {}, false),
      expectedReason: "blur",
    },
    {
      name: "pointercancel",
      trigger: ({ win }) => {
        win.dispatch("pointercancel", { pointerId: 999 }, true);
        win.dispatch("pointercancel", { pointerId: 5 }, true);
      },
      expectedReason: "pointercancel",
    },
    {
      name: "lostpointercapture",
      trigger: ({ target }) => {
        target.dispatch("lostpointercapture", { pointerId: 999 }, false);
        target.dispatch("lostpointercapture", { pointerId: 5 }, false);
      },
      expectedReason: "lostpointercapture",
    },
  ]) {
    const win = createFakeEventTarget();
    const target = createFakePointerTarget();
    const body = createFakeBody();
    const ends = [];

    followDrag(
      { pointerId: 5, clientX: 10, clientY: 10, buttons: 1, currentTarget: target },
      {
        axis: "x",
        win,
        body,
        onEnd: (payload) => ends.push(payload),
      },
    );

    scenario.trigger({ win, target });
    assert.equal(ends.length, 1, `scenario ${scenario.name} should fire onEnd once`);
    assert.equal(ends[0].reason, scenario.expectedReason);
    assert.equal(win.listeners.length, 0);
    assert.equal(target.listeners.length, 0);
    assert.equal(body.classes.size, 0);
  }
});

test("followDrag finish is strictly idempotent across duplicate end events and manual cancel", () => {
  const win = createFakeEventTarget();
  const target = createFakePointerTarget();
  const body = createFakeBody();
  let endCalls = 0;

  const cancel = followDrag(
    { pointerId: 11, clientX: 0, clientY: 0, buttons: 1, currentTarget: target },
    {
      axis: "x",
      win,
      body,
      onEnd: () => {
        endCalls += 1;
        // Re-entrant cancel inside onEnd must not double-fire.
        cancel();
      },
    },
  );

  win.dispatch("pointerup", { pointerId: 11 }, true);
  win.dispatch("blur", {}, false);
  target.dispatch("lostpointercapture", { pointerId: 11 }, false);
  cancel();
  cancel();

  assert.equal(endCalls, 1);
  assert.deepEqual(target.releaseCalls, [11]);
  assert.equal(win.listeners.length, 0);
  assert.equal(target.listeners.length, 0);
  assert.equal(body.classes.size, 0);
});

test("followDrag manual cancel stops drag and cleans up even when capture APIs throw", () => {
  const win = createFakeEventTarget();
  const target = createFakePointerTarget({ throwOnCapture: true, throwOnRelease: true });
  const body = createFakeBody();
  const ends = [];

  const cancel = followDrag(
    { pointerId: 13, clientX: 25, clientY: 30, buttons: 1, currentTarget: target },
    {
      axis: "x",
      win,
      body,
      onEnd: (payload) => ends.push(payload),
    },
  );

  cancel();
  assert.equal(ends.length, 1);
  assert.equal(ends[0].reason, "cancel");
  assert.equal(win.listeners.length, 0);
  assert.equal(target.listeners.length, 0);
  assert.equal(body.classes.size, 0);
});

test("followDrag cleans up body classes and listeners even when onMove or onEnd throws", () => {
  {
    const win = createFakeEventTarget();
    const target = createFakePointerTarget();
    const body = createFakeBody("auto");
    const ends = [];

    followDrag(
      { pointerId: 21, clientX: 10, clientY: 10, buttons: 1, currentTarget: target },
      {
        axis: "x",
        cursor: "col-resize",
        win,
        body,
        onMove: () => {
          throw new Error("boom in move");
        },
        onEnd: (payload) => ends.push(payload),
      },
    );

    assert.throws(
      () => win.dispatch("pointermove", { pointerId: 21, clientX: 30, clientY: 10, buttons: 1 }, true),
      /boom in move/,
    );
    assert.equal(ends.length, 1);
    assert.equal(ends[0].reason, "cancel");
    assert.equal(win.listeners.length, 0);
    assert.equal(target.listeners.length, 0);
    assert.equal(body.classes.size, 0);
    assert.equal(body.style.cursor, "auto");
  }

  {
    const win = createFakeEventTarget();
    const target = createFakePointerTarget();
    const body = createFakeBody();

    followDrag(
      { pointerId: 22, clientX: 10, clientY: 10, buttons: 1, currentTarget: target },
      {
        axis: "y",
        win,
        body,
        onEnd: () => {
          throw new Error("boom in end");
        },
      },
    );

    assert.throws(() => win.dispatch("pointerup", { pointerId: 22 }, true), /boom in end/);
    assert.equal(win.listeners.length, 0);
    assert.equal(target.listeners.length, 0);
    assert.equal(body.classes.size, 0);
  }
});
