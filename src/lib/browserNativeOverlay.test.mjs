import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  FLOATING_OVERLAY_SELECTORS,
  FULLSCREEN_OVERLAY_SELECTORS,
  buildNativeSyncKey,
  computeNativeVisibility,
  detectHostOverlayObstruction,
  isBrowserSelfModalElement,
  isFullscreenViewportOverlay,
  isRenderableNativeRect,
  normalizeNativeSyncPayload,
  parseCssZIndex,
  rectsOverlap,
  shouldFixedElementObstructNativeStage,
} from "./browserNativeOverlay.ts";

describe("browserNativeOverlay", () => {
  it("detects intersecting and non-intersecting rectangles accurately", () => {
    const stage = { x: 420, y: 80, width: 640, height: 600 };
    // Popup inside left chat pane does NOT obstruct right browser stage
    assert.equal(rectsOverlap(stage, { x: 40, y: 120, width: 220, height: 180 }), false);
    // Touching edge only does not overlap
    assert.equal(rectsOverlap(stage, { x: 200, y: 80, width: 220, height: 300 }), false);
    // Overflow menu overlapping top-right of stage DOES overlap
    assert.equal(rectsOverlap(stage, { x: 920, y: 60, width: 180, height: 220 }), true);
    // Full-screen modal backdrop overlaps
    assert.equal(rectsOverlap(stage, { x: 0, y: 0, width: 1200, height: 800 }), true);
  });

  it("validates renderable viewport rectangles", () => {
    assert.equal(isRenderableNativeRect({ x: 100, y: 60, width: 400, height: 300 }), true);
    assert.equal(isRenderableNativeRect({ x: 100, y: 60, width: 20, height: 300 }), false);
    assert.equal(isRenderableNativeRect({ x: Number.NaN, y: 0, width: 400, height: 300 }), false);
    assert.equal(isRenderableNativeRect(null), false);
  });

  it("computes native visibility with overlay, engine mode, and document state guards", () => {
    const stageRect = { x: 300, y: 80, width: 700, height: 500 };
    assert.equal(
      computeNativeVisibility({
        panelVisible: true,
        engineMode: "native",
        hasActiveTab: true,
        stageRect,
        hasBlockingOverlay: false,
      }),
      true,
    );
    assert.equal(
      computeNativeVisibility({
        panelVisible: true,
        engineMode: "chrome",
        hasActiveTab: true,
        stageRect,
        hasBlockingOverlay: false,
      }),
      false,
    );
    assert.equal(
      computeNativeVisibility({
        panelVisible: true,
        engineMode: "native",
        hasActiveTab: true,
        stageRect,
        hasBlockingOverlay: true,
      }),
      false,
    );
    assert.equal(
      computeNativeVisibility({
        panelVisible: false,
        engineMode: "native",
        hasActiveTab: true,
        stageRect,
        hasBlockingOverlay: false,
      }),
      false,
    );
    assert.equal(
      computeNativeVisibility({
        panelVisible: true,
        engineMode: "native",
        hasActiveTab: false,
        stageRect,
        hasBlockingOverlay: false,
      }),
      false,
    );
    assert.equal(
      computeNativeVisibility({
        panelVisible: true,
        engineMode: "native",
        hasActiveTab: true,
        stageRect,
        hasBlockingOverlay: false,
        documentHidden: true,
      }),
      false,
    );
  });

  it("normalizes rounded logical bounds and deduplication keys", () => {
    const payload = normalizeNativeSyncPayload(
      { x: 312.6, y: 74.2, width: 640.4, height: 499.8 },
      true,
    );
    assert.deepEqual(payload, { x: 313, y: 74, width: 640, height: 500, visible: true });
    assert.equal(buildNativeSyncKey(payload), "1:313,74,640x500");

    const hidden = normalizeNativeSyncPayload(null, true);
    assert.equal(hidden.visible, false);
    assert.equal(buildNativeSyncKey(hidden), "0:0,0,0x0");
  });

  it("covers native <dialog open> and all audited host backdrop/floating selectors explicitly", () => {
    assert.ok(FULLSCREEN_OVERLAY_SELECTORS.includes("dialog[open]:not(.ag-browser-modal)"));
    assert.ok(FULLSCREEN_OVERLAY_SELECTORS.includes(".ag-gsearch-backdrop"));
    assert.ok(FULLSCREEN_OVERLAY_SELECTORS.includes(".qo-backdrop"));
    assert.ok(FULLSCREEN_OVERLAY_SELECTORS.includes(".diag-modal-backdrop"));
    assert.ok(FULLSCREEN_OVERLAY_SELECTORS.includes(".ls-drawer-backdrop"));
    assert.ok(FULLSCREEN_OVERLAY_SELECTORS.includes(".chat-composer-modal-backdrop"));
    assert.ok(FULLSCREEN_OVERLAY_SELECTORS.includes(".compact-rail-scrim"));
    assert.ok(FLOATING_OVERLAY_SELECTORS.includes(".ag-ctx-menu"));
    assert.ok(FLOATING_OVERLAY_SELECTORS.includes(".host-quota-popover"));
    assert.ok(FLOATING_OVERLAY_SELECTORS.includes(".md-img-hover-popover"));
    assert.ok(FLOATING_OVERLAY_SELECTORS.includes(".selection-quote-bar"));
    assert.ok(FLOATING_OVERLAY_SELECTORS.includes(".ag-toast"));
  });

  it("classifies custom fullscreen fixed backdrops, overlapping popovers, and safe non-blocking layers accurately", () => {
    const viewport = { width: 1440, height: 900 };
    const rightStage = { x: 760, y: 80, width: 660, height: 780 };

    // 1. Custom fullscreen backdrop (e.g. update dialog / custom modal scrim) ALWAYS obstructs
    assert.equal(isFullscreenViewportOverlay({ x: 0, y: 0, width: 1440, height: 900 }, viewport), true);
    assert.equal(
      shouldFixedElementObstructNativeStage({
        position: "fixed",
        zIndex: "40",
        pointerEvents: "auto",
        rect: { x: 0, y: 0, width: 1440, height: 900 },
        viewport,
        stageRect: rightStage,
      }),
      true,
    );
    // Even if a fullscreen Portal backdrop has `z-index: auto` and covers 80%x80%
    assert.equal(
      shouldFixedElementObstructNativeStage({
        position: "fixed",
        zIndex: "auto",
        pointerEvents: "auto",
        rect: { x: 100, y: 60, width: 1200, height: 760 },
        viewport,
        stageRect: rightStage,
        isPortalChild: true,
      }),
      true,
    );

    // 2. Non-fullscreen fixed card on the left side (not overlapping right stage) does NOT falsely hide
    assert.equal(
      shouldFixedElementObstructNativeStage({
        position: "fixed",
        zIndex: "1200",
        pointerEvents: "auto",
        rect: { x: 40, y: 120, width: 320, height: 260 },
        viewport,
        stageRect: rightStage,
        isPortalChild: true,
      }),
      false,
    );

    // 3. Elevated `position: fixed` popover (z-index >= 20) overlapping right stage DOES obstruct
    assert.equal(
      shouldFixedElementObstructNativeStage({
        position: "fixed",
        zIndex: "950",
        pointerEvents: "auto",
        rect: { x: 900, y: 120, width: 280, height: 220 },
        viewport,
        stageRect: rightStage,
      }),
      true,
    );

    // 4. `pointer-events: none` wallpaper or decorative overlay NEVER falsely triggers
    assert.equal(
      shouldFixedElementObstructNativeStage({
        position: "fixed",
        zIndex: "0",
        pointerEvents: "none",
        rect: { x: 0, y: 0, width: 1440, height: 900 },
        viewport,
        stageRect: rightStage,
        isPortalChild: true,
      }),
      false,
    );
    assert.equal(
      shouldFixedElementObstructNativeStage({
        position: "fixed",
        zIndex: "950",
        pointerEvents: "none",
        rect: { x: 800, y: 120, width: 200, height: 150 },
        viewport,
        stageRect: rightStage,
      }),
      false,
    );

    // 5. Browser panel's own standalone modal backdrop/shell NEVER triggers self-obstruction
    assert.equal(
      shouldFixedElementObstructNativeStage({
        position: "fixed",
        zIndex: "1000",
        pointerEvents: "auto",
        rect: { x: 0, y: 0, width: 1440, height: 900 },
        viewport,
        stageRect: rightStage,
        isSelfBrowserModal: true,
        isPortalChild: true,
      }),
      false,
    );
    assert.equal(
      isBrowserSelfModalElement({
        classList: { contains: (cls) => cls === "ag-browser-modal-backdrop" },
      }),
      true,
    );
    assert.equal(
      isBrowserSelfModalElement({
        classList: { contains: (cls) => cls === "ag-browser-modal" },
      }),
      true,
    );
    assert.equal(
      isBrowserSelfModalElement({
        classList: { contains: (cls) => cls === "brw-overflow-menu" },
      }),
      false,
    );

    // 6. Regular static/relative host layout containers and low-z non-portal nodes do NOT trigger
    assert.equal(
      shouldFixedElementObstructNativeStage({
        position: "relative",
        zIndex: "1000",
        pointerEvents: "auto",
        rect: { x: 0, y: 0, width: 1440, height: 900 },
        viewport,
        stageRect: rightStage,
      }),
      false,
    );
    assert.equal(parseCssZIndex("auto"), null);
    assert.equal(parseCssZIndex("1350"), 1350);
    assert.equal(parseCssZIndex("-1"), -1);
  });

  it("runs detectHostOverlayObstruction end-to-end against <dialog>, SolidJS <Portal> wrappers, wallpaper, and self browser modal", () => {
    class MockHTMLElement {
      constructor({
        tagName = "DIV",
        id = "",
        classes = [],
        attrs = {},
        rect = { left: 0, top: 0, width: 0, height: 0 },
        style = {},
        children = [],
      } = {}) {
        this.tagName = tagName;
        this.id = id;
        this.hidden = false;
        this._classes = new Set(classes);
        this._attrs = { ...attrs };
        this._rect = rect;
        this._style = {
          display: "block",
          visibility: "visible",
          opacity: "1",
          animationName: "none",
          position: "static",
          zIndex: "auto",
          pointerEvents: "auto",
          ...style,
        };
        this.children = children;
        this.classList = { contains: (cls) => this._classes.has(cls) };
      }

      getAttribute(name) {
        return Object.prototype.hasOwnProperty.call(this._attrs, name) ? this._attrs[name] : null;
      }

      hasAttribute(name) {
        return Object.prototype.hasOwnProperty.call(this._attrs, name);
      }

      getBoundingClientRect() {
        return this._rect;
      }
    }

    const prevWindow = globalThis.window;
    const prevDocument = globalThis.document;
    const prevHTMLElement = globalThis.HTMLElement;
    const stageRect = { x: 760, y: 80, width: 660, height: 780 };

    function runWithDom({ bodyChildren = [], selectorMap = {} }) {
      globalThis.HTMLElement = MockHTMLElement;
      globalThis.window = {
        innerWidth: 1440,
        innerHeight: 900,
        getComputedStyle: (el) => el._style,
      };
      globalThis.document = {
        body: { children: bodyChildren },
        querySelectorAll: (sel) => selectorMap[sel] ?? [],
      };
      return detectHostOverlayObstruction(stageRect);
    }

    try {
      // 1. Closed native <dialog data-ag-overlay="fullscreen"> (no `open` attr) must NOT obstruct
      const closedDialog = new MockHTMLElement({
        tagName: "DIALOG",
        classes: ["dialog"],
        attrs: { "data-ag-overlay": "fullscreen" },
        rect: { left: 400, top: 200, width: 520, height: 360 },
      });
      assert.equal(
        runWithDom({
          selectorMap: {
            '[data-ag-overlay="fullscreen"]:not(.ag-browser-modal-backdrop):not(.ag-browser-modal)': [
              closedDialog,
            ],
          },
        }),
        false,
      );

      // 2. Open native <dialog open> (AppUpdater / ConfirmDialog / SshHostModal / HostKeyModal) MUST obstruct
      //    even on first animation frame where opacity starts at 0
      const openUpdateDialog = new MockHTMLElement({
        tagName: "DIALOG",
        classes: ["dialog"],
        attrs: { open: "", "data-ag-overlay": "fullscreen" },
        rect: { left: 100, top: 200, width: 460, height: 340 },
        style: { opacity: "0", animationName: "ag-dialog-in" },
      });
      assert.equal(
        runWithDom({
          selectorMap: {
            "dialog[open]:not(.ag-browser-modal)": [openUpdateDialog],
          },
        }),
        true,
      );

      // 3. SolidJS <Portal> anonymous wrapper <div> containing an unknown custom fullscreen backdrop MUST obstruct
      const customPortalBackdrop = new MockHTMLElement({
        tagName: "DIV",
        classes: ["future-unlisted-scrim"],
        rect: { left: 0, top: 0, width: 1440, height: 900 },
        style: { position: "fixed", zIndex: "50", pointerEvents: "auto" },
      });
      const portalWrapper = new MockHTMLElement({
        tagName: "DIV",
        children: [customPortalBackdrop],
      });
      const appRoot = new MockHTMLElement({
        tagName: "DIV",
        id: "root",
        rect: { left: 0, top: 0, width: 1440, height: 900 },
      });
      assert.equal(
        runWithDom({
          bodyChildren: [appRoot, portalWrapper],
        }),
        true,
      );

      // 4. Browser panel's own standalone modal backdrop + wallpaper slot must NOT falsely obstruct
      const wallpaper = new MockHTMLElement({
        tagName: "DIV",
        classes: ["ag-wallpaper-slot"],
        rect: { left: 0, top: 0, width: 1440, height: 900 },
        style: { position: "fixed", zIndex: "0", pointerEvents: "none" },
      });
      const selfBrowserBackdrop = new MockHTMLElement({
        tagName: "DIV",
        classes: ["ag-modal-backdrop", "ag-browser-modal-backdrop"],
        rect: { left: 0, top: 0, width: 1440, height: 900 },
        style: { position: "fixed", zIndex: "1000", pointerEvents: "auto" },
      });
      const selfPortalWrapper = new MockHTMLElement({
        tagName: "DIV",
        children: [selfBrowserBackdrop],
      });
      assert.equal(
        runWithDom({
          bodyChildren: [appRoot, wallpaper, selfPortalWrapper],
        }),
        false,
      );
    } finally {
      globalThis.window = prevWindow;
      globalThis.document = prevDocument;
      globalThis.HTMLElement = prevHTMLElement;
    }
  });
});
