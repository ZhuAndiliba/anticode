export type HoverAnchorLike = {
  readonly isConnected: boolean;
};

export type HoverTimerHandle = ReturnType<typeof globalThis.setTimeout>;

export type HoverPreviewControllerOptions<T extends { anchor: HoverAnchorLike }> = {
  onChange: (value: T | null) => void;
  setTimeout?: (fn: () => void, ms: number) => HoverTimerHandle;
  clearTimeout?: (handle: HoverTimerHandle) => void;
};

export type HoverPreviewController<T extends { anchor: HoverAnchorLike }> = {
  get: () => T | null;
  show: (next: T, delayMs?: number) => void;
  hide: (predicate?: (current: T) => boolean, delayMs?: number) => void;
  clear: () => void;
  syncLiveness: (isStillPresent?: (current: T) => boolean) => boolean;
  hasPendingTimer: () => boolean;
  dispose: () => void;
};

export function isHoverAnchorAlive(anchor: HoverAnchorLike | null | undefined): boolean {
  return Boolean(anchor && anchor.isConnected);
}

export function shouldDismissOnScroll(
  scrollTarget: EventTarget | null | undefined,
  anchor: HoverAnchorLike | null | undefined,
): boolean {
  if (!isHoverAnchorAlive(anchor)) return true;
  if (!scrollTarget) return true;
  if (typeof Window !== "undefined" && scrollTarget instanceof Window) return true;
  if (typeof Document !== "undefined" && scrollTarget instanceof Document) return true;
  if (scrollTarget === (anchor as unknown)) return true;
  const maybeContainer = scrollTarget as { contains?: (node: unknown) => boolean };
  if (typeof maybeContainer.contains === "function") {
    try {
      return Boolean(maybeContainer.contains(anchor));
    } catch {
      return true;
    }
  }
  return true;
}

export function createHoverPreviewController<T extends { anchor: HoverAnchorLike }>(
  options: HoverPreviewControllerOptions<T>,
): HoverPreviewController<T> {
  const schedule = options.setTimeout ?? ((fn, ms) => globalThis.setTimeout(fn, ms));
  const cancel = options.clearTimeout ?? ((handle) => globalThis.clearTimeout(handle));

  let current: T | null = null;
  let pendingShow: T | null = null;
  let showTimer: HoverTimerHandle | undefined;
  let hideTimer: HoverTimerHandle | undefined;
  let generation = 0;

  function cancelShowTimer() {
    if (showTimer !== undefined) {
      cancel(showTimer);
      showTimer = undefined;
    }
    pendingShow = null;
  }

  function cancelHideTimer() {
    if (hideTimer !== undefined) {
      cancel(hideTimer);
      hideTimer = undefined;
    }
  }

  function setCurrent(next: T | null) {
    if (current === next) return;
    current = next;
    options.onChange(next);
  }

  function clear() {
    generation++;
    cancelShowTimer();
    cancelHideTimer();
    setCurrent(null);
  }

  function show(next: T, delayMs = 0) {
    generation++;
    cancelShowTimer();
    cancelHideTimer();
    if (!isHoverAnchorAlive(next.anchor)) {
      setCurrent(null);
      return;
    }
    if (delayMs > 0) {
      const token = generation;
      pendingShow = next;
      showTimer = schedule(() => {
        showTimer = undefined;
        const candidate = pendingShow;
        pendingShow = null;
        if (token !== generation || !candidate || !isHoverAnchorAlive(candidate.anchor)) {
          return;
        }
        setCurrent(candidate);
      }, delayMs);
      return;
    }
    setCurrent(next);
  }

  function hide(predicate?: (item: T) => boolean, delayMs = 0) {
    if (pendingShow && (!predicate || predicate(pendingShow))) {
      generation++;
      cancelShowTimer();
    }
    if (!current) return;
    if (predicate && !predicate(current)) return;

    cancelHideTimer();
    if (delayMs > 0) {
      const token = ++generation;
      hideTimer = schedule(() => {
        hideTimer = undefined;
        if (token !== generation || !current) return;
        if (predicate && !predicate(current)) return;
        setCurrent(null);
      }, delayMs);
      return;
    }
    generation++;
    setCurrent(null);
  }

  function syncLiveness(isStillPresent?: (item: T) => boolean): boolean {
    let dismissed = false;
    if (pendingShow) {
      const pendingOk =
        isHoverAnchorAlive(pendingShow.anchor) &&
        (!isStillPresent || isStillPresent(pendingShow));
      if (!pendingOk) {
        generation++;
        cancelShowTimer();
        dismissed = true;
      }
    }
    if (current) {
      const currentOk =
        isHoverAnchorAlive(current.anchor) &&
        (!isStillPresent || isStillPresent(current));
      if (!currentOk) {
        clear();
        return true;
      }
    }
    return dismissed;
  }

  return {
    get: () => current,
    show,
    hide,
    clear,
    syncLiveness,
    hasPendingTimer: () => showTimer !== undefined || hideTimer !== undefined,
    dispose: clear,
  };
}

export type HoverDismissWindowLike = {
  addEventListener: (
    type: string,
    listener: EventListenerOrEventListenerObject,
    options?: boolean | AddEventListenerOptions,
  ) => void;
  removeEventListener: (
    type: string,
    listener: EventListenerOrEventListenerObject,
    options?: boolean | EventListenerOptions,
  ) => void;
};

export type HoverDismissDocumentLike = HoverDismissWindowLike & {
  readonly hidden?: boolean;
  readonly documentElement?: HoverDismissWindowLike | null;
};

export function bindHoverPreviewDismiss(opts: {
  windowObj: HoverDismissWindowLike;
  documentObj: HoverDismissDocumentLike;
  getAnchor: () => HoverAnchorLike | null | undefined;
  onDismiss: () => void;
}): () => void {
  const { windowObj, documentObj, getAnchor, onDismiss } = opts;
  const docEl = documentObj.documentElement ?? null;

  const onPointerDown = () => {
    onDismiss();
  };
  const onKeyDown = (event: Event) => {
    const key = (event as KeyboardEvent).key;
    if (key === "Escape") {
      onDismiss();
    }
  };
  const onVisibilityChange = () => {
    if (documentObj.hidden) {
      onDismiss();
    }
  };
  const onWindowBlur = () => {
    onDismiss();
  };
  const onDocumentLeave = () => {
    onDismiss();
  };
  const onResize = () => {
    onDismiss();
  };
  const onScroll = (event: Event) => {
    if (shouldDismissOnScroll(event.target, getAnchor())) {
      onDismiss();
    }
  };

  documentObj.addEventListener("pointerdown", onPointerDown, true);
  documentObj.addEventListener("keydown", onKeyDown, true);
  documentObj.addEventListener("visibilitychange", onVisibilityChange);
  docEl?.addEventListener("mouseleave", onDocumentLeave);
  windowObj.addEventListener("blur", onWindowBlur);
  windowObj.addEventListener("resize", onResize);
  windowObj.addEventListener("scroll", onScroll, true);

  return () => {
    documentObj.removeEventListener("pointerdown", onPointerDown, true);
    documentObj.removeEventListener("keydown", onKeyDown, true);
    documentObj.removeEventListener("visibilitychange", onVisibilityChange);
    docEl?.removeEventListener("mouseleave", onDocumentLeave);
    windowObj.removeEventListener("blur", onWindowBlur);
    windowObj.removeEventListener("resize", onResize);
    windowObj.removeEventListener("scroll", onScroll, true);
  };
}
