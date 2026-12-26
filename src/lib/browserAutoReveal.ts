import type { BrowserAiActivityEvent } from "../types";

const DEFAULT_SESSION_KEY = "default";

const ALWAYS_REVEAL_TOOLS: ReadonlySet<string> = new Set([
  "browser_navigate",
  "browser_tabs",
]);

function normalizeSessionKey(sessionKey?: string | null): string {
  const trimmed = (sessionKey ?? "").trim();
  return trimmed || DEFAULT_SESSION_KEY;
}

export type BrowserAutoRevealInput = {
  event: BrowserAiActivityEvent;
  currentSessionKey: string;
  isBrowserTabActive: boolean;
  panelOpen: boolean;
  userDismissedSessionKey: string | null;
  hasAutoRevealedSessionKey: string | null;
};

export type BrowserAutoRevealDecision = {
  shouldReveal: boolean;
  shouldRefresh: boolean;
  nextUserDismissedSessionKey: string | null;
  nextHasAutoRevealedSessionKey: string | null;
};

/**
 * Pure state machine deciding whether an incoming `browser-ai-activity` event
 * should gently reveal the built-in Browser workbench tab without hijacking focus
 * after the user explicitly switched away.
 */
export function resolveBrowserAutoReveal(
  input: BrowserAutoRevealInput,
): BrowserAutoRevealDecision {
  const curSession = normalizeSessionKey(input.currentSessionKey);
  const rawEvtSession = input.event.sessionKey?.trim();
  const evtSession = rawEvtSession ? normalizeSessionKey(rawEvtSession) : null;
  const dismissedSession = input.userDismissedSessionKey
    ? normalizeSessionKey(input.userDismissedSessionKey)
    : null;

  // Rule 2: Ignore background activity belonging to another conversation session.
  if (evtSession !== null && evtSession !== curSession) {
    return {
      shouldReveal: false,
      shouldRefresh: false,
      nextUserDismissedSessionKey: input.userDismissedSessionKey,
      nextHasAutoRevealedSessionKey: input.hasAutoRevealedSessionKey,
    };
  }

  // Rule 1: Read-only / wait / eval / close tools never auto-reveal the panel.
  if (!input.event.shouldReveal) {
    return {
      shouldReveal: false,
      shouldRefresh: false,
      nextUserDismissedSessionKey: input.userDismissedSessionKey,
      nextHasAutoRevealedSessionKey: input.hasAutoRevealedSessionKey,
    };
  }

  // Rule 3: User is already looking at the Browser tab — no redundant tab switch, just refresh.
  if (input.panelOpen && input.isBrowserTabActive) {
    return {
      shouldReveal: false,
      shouldRefresh: true,
      nextUserDismissedSessionKey:
        dismissedSession === curSession ? null : input.userDismissedSessionKey,
      nextHasAutoRevealedSessionKey: curSession,
    };
  }

  // Rule 4: Explicit navigation / new-or-select tab always gently reveals and clears dismissed state.
  if (ALWAYS_REVEAL_TOOLS.has(input.event.tool)) {
    return {
      shouldReveal: true,
      shouldRefresh: true,
      nextUserDismissedSessionKey: null,
      nextHasAutoRevealedSessionKey: curSession,
    };
  }

  // Rule 5: Interactive tools (click/type/scroll/screenshot) respect manual user dismissal.
  if (dismissedSession === curSession) {
    return {
      shouldReveal: false,
      shouldRefresh: true,
      nextUserDismissedSessionKey: input.userDismissedSessionKey,
      nextHasAutoRevealedSessionKey: input.hasAutoRevealedSessionKey,
    };
  }

  return {
    shouldReveal: true,
    shouldRefresh: true,
    nextUserDismissedSessionKey: input.userDismissedSessionKey,
    nextHasAutoRevealedSessionKey: curSession,
  };
}

export function shouldAutoRevealBrowserPanel(input: BrowserAutoRevealInput): boolean {
  return resolveBrowserAutoReveal(input).shouldReveal;
}

/**
 * Updates `userDismissedSessionKey` when the user manually switches tabs or collapses/expands
 * the workbench panel.
 * - Switching back to a visible Browser tab clears the dismissed marker.
 * - Leaving a visible Browser tab (to another tab or collapsing the panel) marks the session dismissed.
 */
export function recordUserDismissedBrowserPanel(params: {
  currentSessionKey: string;
  wasBrowserVisible: boolean;
  nextTab: string;
  nextPanelOpen: boolean;
  prevDismissedSessionKey: string | null;
}): string | null {
  const curSession = normalizeSessionKey(params.currentSessionKey);
  if (params.nextPanelOpen && params.nextTab === "Browser") {
    return null;
  }
  if (params.wasBrowserVisible && (!params.nextPanelOpen || params.nextTab !== "Browser")) {
    return curSession;
  }
  return params.prevDismissedSessionKey;
}
