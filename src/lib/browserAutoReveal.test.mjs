import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  recordUserDismissedBrowserPanel,
  resolveBrowserAutoReveal,
  shouldAutoRevealBrowserPanel,
} from "./browserAutoReveal.ts";

describe("browserAutoReveal", () => {
  const SESSION_A = '["local","/repo","cascade-a"]';
  const SESSION_B = '["local","/repo","cascade-b"]';

  it("never auto-reveals when event.shouldReveal is false", () => {
    for (const tool of [
      "browser_state",
      "browser_console",
      "browser_network",
      "browser_dom_query",
      "browser_snapshot",
      "browser_wait",
      "browser_eval",
      "browser_tabs",
    ]) {
      const res = resolveBrowserAutoReveal({
        event: { tool, tabId: "nat-1", sessionKey: SESSION_A, shouldReveal: false },
        currentSessionKey: SESSION_A,
        isBrowserTabActive: false,
        panelOpen: false,
        userDismissedSessionKey: null,
        hasAutoRevealedSessionKey: null,
      });
      assert.equal(res.shouldReveal, false, `${tool} with shouldReveal=false must not reveal`);
      assert.equal(res.shouldRefresh, false);
    }
  });

  it("ignores background activity from other conversation sessions", () => {
    const res = resolveBrowserAutoReveal({
      event: {
        tool: "browser_navigate",
        tabId: "nat-9",
        sessionKey: SESSION_B,
        shouldReveal: true,
      },
      currentSessionKey: SESSION_A,
      isBrowserTabActive: false,
      panelOpen: false,
      userDismissedSessionKey: null,
      hasAutoRevealedSessionKey: null,
    });
    assert.equal(res.shouldReveal, false);
    assert.equal(res.shouldRefresh, false);
    assert.equal(res.nextHasAutoRevealedSessionKey, null);
  });

  it("auto-reveals on first AI navigation or interaction when browser tab is hidden", () => {
    assert.equal(
      shouldAutoRevealBrowserPanel({
        event: {
          tool: "browser_navigate",
          tabId: "nat-1",
          sessionKey: SESSION_A,
          shouldReveal: true,
        },
        currentSessionKey: SESSION_A,
        isBrowserTabActive: false,
        panelOpen: false,
        userDismissedSessionKey: null,
        hasAutoRevealedSessionKey: null,
      }),
      true,
    );

    const clickDecision = resolveBrowserAutoReveal({
      event: {
        tool: "browser_click",
        tabId: "nat-1",
        sessionKey: SESSION_A,
        shouldReveal: true,
      },
      currentSessionKey: SESSION_A,
      isBrowserTabActive: false,
      panelOpen: true,
      userDismissedSessionKey: null,
      hasAutoRevealedSessionKey: null,
    });
    assert.equal(clickDecision.shouldReveal, true);
    assert.equal(clickDecision.shouldRefresh, true);
    assert.equal(clickDecision.nextHasAutoRevealedSessionKey, SESSION_A);
  });

  it("does not redundantly switch tabs when browser is already visible, while still requesting refresh", () => {
    const res = resolveBrowserAutoReveal({
      event: {
        tool: "browser_navigate",
        tabId: "nat-1",
        sessionKey: SESSION_A,
        shouldReveal: true,
      },
      currentSessionKey: SESSION_A,
      isBrowserTabActive: true,
      panelOpen: true,
      userDismissedSessionKey: SESSION_A,
      hasAutoRevealedSessionKey: null,
    });
    assert.equal(res.shouldReveal, false);
    assert.equal(res.shouldRefresh, true);
    assert.equal(res.nextUserDismissedSessionKey, null);
    assert.equal(res.nextHasAutoRevealedSessionKey, SESSION_A);
  });

  it("respects manual dismissal for click/type/scroll/screenshot, but re-reveals on explicit navigate/tabs", () => {
    // User manually switches away from visible Browser tab to Files
    const dismissed = recordUserDismissedBrowserPanel({
      currentSessionKey: SESSION_A,
      wasBrowserVisible: true,
      nextTab: "Files",
      nextPanelOpen: true,
      prevDismissedSessionKey: null,
    });
    assert.equal(dismissed, SESSION_A);

    // Subsequent click / type / scroll / screenshot must NOT hijack focus back
    for (const tool of ["browser_click", "browser_type", "browser_scroll", "browser_screenshot"]) {
      const res = resolveBrowserAutoReveal({
        event: { tool, tabId: "nat-1", sessionKey: SESSION_A, shouldReveal: true },
        currentSessionKey: SESSION_A,
        isBrowserTabActive: false,
        panelOpen: true,
        userDismissedSessionKey: dismissed,
        hasAutoRevealedSessionKey: SESSION_A,
      });
      assert.equal(res.shouldReveal, false, `${tool} must not hijack after manual dismissal`);
      assert.equal(res.shouldRefresh, true);
      assert.equal(res.nextUserDismissedSessionKey, SESSION_A);
    }

    // Explicit browser_navigate or browser_tabs(new/select) re-reveals and clears dismissed marker
    for (const tool of ["browser_navigate", "browser_tabs"]) {
      const res = resolveBrowserAutoReveal({
        event: { tool, tabId: "nat-2", sessionKey: SESSION_A, shouldReveal: true },
        currentSessionKey: SESSION_A,
        isBrowserTabActive: false,
        panelOpen: true,
        userDismissedSessionKey: dismissed,
        hasAutoRevealedSessionKey: SESSION_A,
      });
      assert.equal(res.shouldReveal, true, `${tool} should reveal again`);
      assert.equal(res.shouldRefresh, true);
      assert.equal(res.nextUserDismissedSessionKey, null);
    }
  });

  it("clears dismissed marker when user manually switches back to Browser tab or closes non-browser tab safely", () => {
    // Closing/switching when Browser was NOT visible should not mark Browser as dismissed
    const stillNull = recordUserDismissedBrowserPanel({
      currentSessionKey: SESSION_A,
      wasBrowserVisible: false,
      nextTab: "Git",
      nextPanelOpen: true,
      prevDismissedSessionKey: null,
    });
    assert.equal(stillNull, null);

    // Collapsing panel while viewing Browser marks current session dismissed
    const dismissedByCollapse = recordUserDismissedBrowserPanel({
      currentSessionKey: SESSION_A,
      wasBrowserVisible: true,
      nextTab: "Browser",
      nextPanelOpen: false,
      prevDismissedSessionKey: null,
    });
    assert.equal(dismissedByCollapse, SESSION_A);

    // Switching back to visible Browser clears dismissed marker
    const cleared = recordUserDismissedBrowserPanel({
      currentSessionKey: SESSION_A,
      wasBrowserVisible: false,
      nextTab: "Browser",
      nextPanelOpen: true,
      prevDismissedSessionKey: dismissedByCollapse,
    });
    assert.equal(cleared, null);
  });
});
