import assert from "node:assert/strict";
import test from "node:test";
import {
  captureOverlayTrigger,
  isTopmostModal,
  restoreOverlayFocus,
  trapOverlayTab,
} from "./overlayFocus.ts";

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

test("isTopmostModal respects stacked aria-modal portals and top-layer <dialog open>", () => {
  const openDialogs = [];
  const ariaModals = [];
  const doc = {
    querySelectorAll: (selector) => {
      if (selector === "dialog[open]") return openDialogs;
      if (selector === '[role="dialog"][aria-modal="true"]') return ariaModals;
      return [];
    },
  };
  const makeNode = ({ modal = null, dialog = null, connected = true } = {}) => {
    const node = {
      isConnected: connected,
      ownerDocument: doc,
      closest: (selector) => {
        if (selector === "dialog[open]") return dialog === "self" ? node : dialog;
        if (selector === '[role="dialog"][aria-modal="true"]') return modal === "self" ? node : modal;
        return null;
      },
      querySelectorAll: () => [],
    };
    return node;
  };

  const artifactBackdrop = makeNode({ modal: "self" });
  const artifactCard = makeNode({ modal: artifactBackdrop });
  const lightboxDialog = makeNode({ modal: "self" });
  const confirmDialog = makeNode({ dialog: "self" });
  const closeGuardDialog = makeNode({ dialog: "self" });
  const rail = makeNode();

  // No modal open: non-modal overlay is topmost; disconnected/null is not.
  assert.equal(isTopmostModal(rail), true);
  assert.equal(isTopmostModal(makeNode({ connected: false })), false);
  assert.equal(isTopmostModal(null), false);

  // Single modal open (ArtifactViewerModal).
  ariaModals.push(artifactBackdrop);
  assert.equal(isTopmostModal(artifactCard), true);
  assert.equal(isTopmostModal(artifactBackdrop), true);
  assert.equal(isTopmostModal(rail), false);

  // Stacked portal modal above it (MarkdownMessage lightbox inside ArtifactViewerModal).
  ariaModals.push(lightboxDialog);
  assert.equal(isTopmostModal(artifactCard), false);
  assert.equal(isTopmostModal(lightboxDialog), true);

  // Top-layer native <dialog open> (ConfirmDialog / Close Guard) sits above all aria-modal portals.
  openDialogs.push(confirmDialog);
  assert.equal(isTopmostModal(artifactCard), false);
  assert.equal(isTopmostModal(lightboxDialog), false);
  assert.equal(isTopmostModal(confirmDialog), true);

  // A second top-layer <dialog open> supersedes the first.
  openDialogs.push(closeGuardDialog);
  assert.equal(isTopmostModal(confirmDialog), false);
  assert.equal(isTopmostModal(closeGuardDialog), true);

  // Closing top-layer dialogs restores topmost status to lightbox, then artifact modal.
  openDialogs.length = 0;
  assert.equal(isTopmostModal(lightboxDialog), true);
  assert.equal(isTopmostModal(artifactCard), false);

  ariaModals.pop();
  assert.equal(isTopmostModal(artifactCard), true);
});

test("trapOverlayTab ignores Tab when beneath a stacked modal, <dialog open>, or during IME composition", () => {
  const focused = [];
  const openDialogs = [];
  const ariaModals = [];
  const doc = {
    activeElement: null,
    defaultView: { getComputedStyle: () => ({ visibility: "visible" }) },
    querySelectorAll: (selector) => {
      if (selector === "dialog[open]") return openDialogs;
      if (selector === '[role="dialog"][aria-modal="true"]') return ariaModals;
      return [];
    },
  };
  const makeControl = (name) => ({
    isConnected: true,
    tabIndex: 0,
    matches: () => false,
    closest: () => null,
    getClientRects: () => [{}],
    focus: () => focused.push(name),
  });
  const makeModal = (name, controls) => {
    const backdrop = {
      isConnected: true,
      ownerDocument: doc,
      closest: (sel) => (sel === '[role="dialog"][aria-modal="true"]' ? backdrop : null),
    };
    const card = {
      ...makeControl(name),
      ownerDocument: doc,
      closest: (sel) => (sel === '[role="dialog"][aria-modal="true"]' ? backdrop : null),
      querySelectorAll: () => controls,
    };
    return { backdrop, card };
  };

  const baseStop = makeControl("artifact-close");
  const topStop = makeControl("lightbox-close");
  const artifact = makeModal("artifact-card", [baseStop]);
  const lightbox = makeModal("lightbox-card", [topStop]);
  ariaModals.push(artifact.backdrop, lightbox.backdrop);

  const sendTab = (container, extra = {}) => {
    let prevented = false;
    trapOverlayTab(
      { key: "Tab", shiftKey: false, preventDefault: () => { prevented = true; }, ...extra },
      container,
    );
    return prevented;
  };

  // Underlying ArtifactViewerModal must NOT intercept Tab while lightbox is open above it.
  doc.activeElement = topStop;
  assert.equal(sendTab(artifact.card), false);
  // Topmost lightbox traps Tab inside itself.
  assert.equal(sendTab(lightbox.card), true);
  assert.deepEqual(focused, ["lightbox-close"]);

  // While a native <dialog open> is open, NEITHER portal modal intercepts Tab.
  const confirmDialog = { isConnected: true, ownerDocument: doc, closest: () => null };
  openDialogs.push(confirmDialog);
  assert.equal(sendTab(artifact.card), false);
  assert.equal(sendTab(lightbox.card), false);

  // Composition / defaultPrevented / modifier keys are ignored even when topmost.
  openDialogs.length = 0;
  assert.equal(sendTab(lightbox.card, { isComposing: true }), false);
  assert.equal(sendTab(lightbox.card, { keyCode: 229 }), false);
  assert.equal(sendTab(lightbox.card, { defaultPrevented: true }), false);
  assert.equal(sendTab(lightbox.card, { ctrlKey: true }), false);
  assert.deepEqual(focused, ["lightbox-close"]);
});

test("captureOverlayTrigger preserves saved external trigger across truthy-to-truthy switches", () => {
  const body = { isConnected: true, matches: () => false, closest: () => null, focus: () => {} };
  const doc = { body };
  body.ownerDocument = doc;
  const makeEl = (connected = true) => ({
    isConnected: connected,
    ownerDocument: doc,
    matches: () => false,
    closest: () => null,
    focus: () => {},
  });
  const externalBtn = makeEl();
  const otherExternalBtn = makeEl();
  const insideCloseBtn = makeEl();
  const modalContainer = { contains: (node) => node === insideCloseBtn };

  // Initial open captures external trigger.
  const saved = captureOverlayTrigger(null, modalContainer, externalBtn);
  assert.equal(saved, externalBtn);

  // Direct truthy->truthy switch while focus is inside the open modal keeps saved external trigger.
  assert.equal(captureOverlayTrigger(saved, modalContainer, insideCloseBtn), externalBtn);

  // Direct truthy->truthy switch where inner content unmounted and focus dropped to body/null keeps saved trigger.
  assert.equal(captureOverlayTrigger(saved, modalContainer, body), externalBtn);
  assert.equal(captureOverlayTrigger(saved, modalContainer, null), externalBtn);

  // Never captures an element inside the modal even when no previous trigger was saved.
  assert.equal(captureOverlayTrigger(null, modalContainer, insideCloseBtn), null);

  // Genuine external focus change updates trigger.
  assert.equal(captureOverlayTrigger(saved, modalContainer, otherExternalBtn), otherExternalBtn);
});
