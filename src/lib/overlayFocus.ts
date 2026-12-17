export type FocusTarget = Pick<HTMLElement, "isConnected" | "matches" | "closest" | "focus">;

type ModalContainer = Pick<HTMLElement, "isConnected" | "closest"> & {
  ownerDocument: Pick<Document, "querySelectorAll"> | null;
};

const TOP_LAYER_DIALOG_SELECTOR = "dialog[open]";
const MODAL_DIALOG_SELECTOR = '[role="dialog"][aria-modal="true"]';

function isFocusTarget(value: unknown): value is FocusTarget & { ownerDocument?: { body?: unknown } | null } {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Partial<FocusTarget>;
  return typeof candidate.focus === "function"
    && typeof candidate.matches === "function"
    && typeof candidate.closest === "function";
}

export function restoreOverlayFocus(target: FocusTarget | null | undefined): void {
  if (target?.isConnected && !target.matches(":disabled") && !target.closest("[inert]")) {
    target.focus({ preventScroll: true });
  }
}

export function captureOverlayTrigger(
  saved: FocusTarget | null,
  container?: Pick<HTMLElement, "contains"> | null,
  active: unknown = typeof document !== "undefined" ? document.activeElement : null,
): FocusTarget | null {
  const candidate = isFocusTarget(active) ? active : null;
  if (candidate && container?.contains(candidate as unknown as Node)) {
    return saved;
  }
  const body = candidate?.ownerDocument?.body
    ?? (saved as { ownerDocument?: { body?: unknown } | null } | null)?.ownerDocument?.body
    ?? (typeof document !== "undefined" ? document.body : null);
  if (saved?.isConnected && (!candidate || candidate === body)) {
    return saved;
  }
  return candidate;
}

export function isTopmostModal(container: ModalContainer | null | undefined): boolean {
  if (!container?.isConnected) return false;
  const doc = container.ownerDocument;
  if (!doc || typeof doc.querySelectorAll !== "function") return false;

  const openDialogs = Array.from(doc.querySelectorAll(TOP_LAYER_DIALOG_SELECTOR));
  if (openDialogs.length > 0) {
    const ownDialog = container.closest(TOP_LAYER_DIALOG_SELECTOR);
    if (!ownDialog || openDialogs[openDialogs.length - 1] !== ownDialog) return false;
    const nestedModals = typeof ownDialog.querySelectorAll === "function"
      ? Array.from(ownDialog.querySelectorAll(MODAL_DIALOG_SELECTOR))
      : [];
    if (nestedModals.length === 0) return true;
    const ownModal = container.closest(MODAL_DIALOG_SELECTOR);
    return ownModal !== null && nestedModals[nestedModals.length - 1] === ownModal;
  }

  const modals = Array.from(doc.querySelectorAll(MODAL_DIALOG_SELECTOR));
  if (modals.length === 0) return true;
  const ownModal = container.closest(MODAL_DIALOG_SELECTOR);
  return ownModal !== null && modals[modals.length - 1] === ownModal;
}

export function trapOverlayTab(event: KeyboardEvent, container: HTMLElement): void {
  if (
    event.key !== "Tab"
    || event.defaultPrevented
    || event.isComposing
    || event.keyCode === 229
    || event.ctrlKey
    || event.metaKey
    || event.altKey
  ) {
    return;
  }
  const doc = container.ownerDocument;
  if (typeof doc?.querySelectorAll === "function" && !isTopmostModal(container)) return;
  const { activeElement, defaultView } = doc;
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
