type FocusTarget = Pick<HTMLElement, "isConnected" | "matches" | "closest" | "focus">;

export function restoreOverlayFocus(target: FocusTarget | null | undefined): void {
  if (target?.isConnected && !target.matches(":disabled") && !target.closest("[inert]")) {
    target.focus({ preventScroll: true });
  }
}

export function trapOverlayTab(event: KeyboardEvent, container: HTMLElement): void {
  if (event.key !== "Tab" || event.defaultPrevented) return;
  const { activeElement, defaultView } = container.ownerDocument;
  const stops = Array.from(container.querySelectorAll<HTMLElement>(
    "a[href], button, input, select, textarea, summary, [tabindex], [contenteditable]",
  )).filter((element) => element.tabIndex >= 0 && !element.matches(":disabled") &&
    !element.closest("[inert]") && element.getClientRects().length &&
    defaultView?.getComputedStyle(element).visibility === "visible");
  const index = stops.indexOf(activeElement as HTMLElement);
  if (index >= 0 && (event.shiftKey ? index > 0 : index < stops.length - 1)) return;
  event.preventDefault();
  restoreOverlayFocus((event.shiftKey ? stops.at(-1) : stops[0]) ?? container);
}
