type FocusTarget = Pick<HTMLElement, "isConnected" | "matches" | "closest" | "focus">;

export function restoreOverlayFocus(target: FocusTarget | null | undefined): void {
  if (target?.isConnected && !target.matches(":disabled") && !target.closest("[inert]")) {
    target.focus({ preventScroll: true });
  }
}
