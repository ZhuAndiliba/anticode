export function reorderTabs<T>(tabs: T[], source: T, target: T, after: boolean): T[] {
  const from = tabs.indexOf(source);
  const to = tabs.indexOf(target);
  if (source === target || from < 0 || to < 0) return tabs;
  const insertion = to + Number(after) - Number(from < to);
  if (insertion === from) return tabs;
  const next = tabs.slice();
  next.splice(from, 1);
  next.splice(insertion, 0, source);
  return next;
}

export type TreeItem = { path: string; directory: boolean };

export function selectTreeItems(
  selected: readonly TreeItem[],
  visible: readonly TreeItem[],
  target: TreeItem,
  anchor: string | undefined,
  range: boolean,
  additive: boolean,
): TreeItem[] {
  if (!range && additive && selected.some((item) => item.path === target.path)) {
    return selected.filter((item) => item.path !== target.path);
  }
  const from = range ? visible.findIndex((item) => item.path === anchor) : -1;
  const to = range ? visible.findIndex((item) => item.path === target.path) : -1;
  const next =
    from < 0 || to < 0
      ? [target]
      : visible.slice(Math.min(from, to), Math.max(from, to) + 1);
  return Array.from(
    new Map((additive ? [...selected, ...next] : next).map((item) => [item.path, item])).values(),
  );
}

export function uncoveredTreeItems(items: readonly TreeItem[]): TreeItem[] {
  const unique = new Map(items.map((item) => [item.path, item]));
  return [...unique.values()].filter((item) => {
    for (let i = item.path.lastIndexOf("/"); i >= 0; i = item.path.lastIndexOf("/", i - 1)) {
      if (i === 0) break;
      if (unique.get(item.path.slice(0, i))?.directory) return false;
    }
    return true;
  });
}

// ---------------------------------------------------------------------------
// Generic ordered-list multi-selection & keyboard navigation
// ---------------------------------------------------------------------------

export type OrderedSelection = {
  /** Order-preserving unique list of selected item IDs. */
  selectedIds: readonly string[];
  /** Currently focused item ID (keyboard cursor). */
  focusedId: string | null;
  /** Anchor item ID for Shift range selection. */
  anchorId: string | null;
};

export type OrderedSelectOptions = {
  /** Shift range selection from anchor to target. */
  range?: boolean;
  /** Cmd/Ctrl toggle selection (or additive union when combined with range). */
  toggle?: boolean;
  /** Fallback anchor ID when state.anchorId is null (e.g. currently open conversation). */
  defaultAnchorId?: string | null;
};

export type OrderedNavigationDirection = "up" | "down" | "first" | "last";

export type OrderedNavigateOptions = {
  /** Shift+Arrow range extension from anchor. */
  extend?: boolean;
  /** Fallback cursor ID when state.focusedId is null. */
  fallbackFocusId?: string | null;
  /** Preserve existing selectedIds on plain arrow move (e.g. explicit checkbox mode). */
  preserveSelection?: boolean;
  /** Select the newly focused single item on plain arrow move (when preserveSelection is false). */
  selectOnMove?: boolean;
};

export type OrderedContextMenuResult = {
  selection: OrderedSelection;
  targetIds: string[];
  isBatch: boolean;
};

export const EMPTY_ORDERED_SELECTION: OrderedSelection = {
  selectedIds: [],
  focusedId: null,
  anchorId: null,
};

function dedupeIds(ids: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const id of ids) {
    if (seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

export function isToggleModifier(event: { metaKey?: boolean; ctrlKey?: boolean }): boolean {
  return Boolean(event.metaKey || event.ctrlKey);
}

/**
 * Update ordered selection after clicking/toggling `targetId` over `visibleIds`.
 * - `range` (`Shift`): selects inclusive range between anchor and target; keeps anchor stable.
 * - `range && toggle` (`Cmd/Ctrl + Shift`): unions the range into existing selection.
 * - `toggle` (`Cmd/Ctrl`): adds or removes `targetId` and moves anchor/focus to it.
 * - plain click (`!range && !toggle`): selects only `[targetId]` and sets anchor/focus to it.
 */
export function selectOrderedItems(
  state: OrderedSelection,
  visibleIds: readonly string[],
  targetId: string,
  options: OrderedSelectOptions = {},
): OrderedSelection {
  const range = Boolean(options.range);
  const toggle = Boolean(options.toggle);

  if (range) {
    const anchorCandidate = state.anchorId ?? options.defaultAnchorId ?? state.focusedId;
    const from = anchorCandidate != null ? visibleIds.indexOf(anchorCandidate) : -1;
    const to = visibleIds.indexOf(targetId);
    if (from >= 0 && to >= 0 && anchorCandidate != null) {
      const slice = visibleIds.slice(Math.min(from, to), Math.max(from, to) + 1);
      return {
        selectedIds: toggle ? dedupeIds([...state.selectedIds, ...slice]) : slice,
        focusedId: targetId,
        anchorId: anchorCandidate,
      };
    }
    return {
      selectedIds: toggle ? dedupeIds([...state.selectedIds, targetId]) : [targetId],
      focusedId: targetId,
      anchorId: targetId,
    };
  }

  if (toggle) {
    const exists = state.selectedIds.includes(targetId);
    const nextIds = exists
      ? state.selectedIds.filter((id) => id !== targetId)
      : dedupeIds([...state.selectedIds, targetId]);
    return {
      selectedIds: nextIds,
      focusedId: targetId,
      anchorId: targetId,
    };
  }

  return {
    selectedIds: [targetId],
    focusedId: targetId,
    anchorId: targetId,
  };
}

/**
 * Move keyboard focus over `visibleIds` (`ArrowUp`, `ArrowDown`, `Home`, `End`),
 * optionally extending a contiguous range when `extend` (`Shift`) is true.
 */
export function navigateOrderedSelection(
  state: OrderedSelection,
  visibleIds: readonly string[],
  direction: OrderedNavigationDirection,
  options: OrderedNavigateOptions = {},
): OrderedSelection {
  if (visibleIds.length === 0) {
    return {
      selectedIds: options.preserveSelection ? state.selectedIds : [],
      focusedId: null,
      anchorId: null,
    };
  }

  const currentId = state.focusedId ?? options.fallbackFocusId ?? null;
  const curIdx = currentId != null ? visibleIds.indexOf(currentId) : -1;

  let nextIdx: number;
  if (direction === "first") {
    nextIdx = 0;
  } else if (direction === "last") {
    nextIdx = visibleIds.length - 1;
  } else if (direction === "down") {
    nextIdx = curIdx < 0 ? 0 : Math.min(visibleIds.length - 1, curIdx + 1);
  } else {
    nextIdx = curIdx < 0 ? visibleIds.length - 1 : Math.max(0, curIdx - 1);
  }

  const nextId = visibleIds[nextIdx];

  if (options.extend) {
    const anchorCandidate =
      state.anchorId && visibleIds.includes(state.anchorId)
        ? state.anchorId
        : curIdx >= 0
          ? visibleIds[curIdx]
          : nextId;
    const from = visibleIds.indexOf(anchorCandidate);
    const slice =
      from >= 0
        ? visibleIds.slice(Math.min(from, nextIdx), Math.max(from, nextIdx) + 1)
        : [nextId];
    return {
      selectedIds: slice,
      focusedId: nextId,
      anchorId: anchorCandidate,
    };
  }

  if (options.preserveSelection) {
    return {
      selectedIds: state.selectedIds,
      focusedId: nextId,
      anchorId: nextId,
    };
  }

  return {
    selectedIds: options.selectOnMove ? [nextId] : [],
    focusedId: nextId,
    anchorId: nextId,
  };
}

/**
 * Clear multi-selection (e.g. `Escape`), keeping keyboard focus on the current item.
 */
export function clearOrderedSelection(state: OrderedSelection): OrderedSelection {
  if (state.selectedIds.length === 0 && state.anchorId === state.focusedId) {
    return state;
  }
  return {
    selectedIds: [],
    focusedId: state.focusedId,
    anchorId: state.focusedId,
  };
}

/**
 * Select every ID in `visibleIds` (e.g. `Cmd/Ctrl+A`), keeping a valid focus/anchor.
 */
export function selectAllOrderedItems(
  state: OrderedSelection,
  visibleIds: readonly string[],
): OrderedSelection {
  if (visibleIds.length === 0) return EMPTY_ORDERED_SELECTION;
  const focusedId =
    state.focusedId && visibleIds.includes(state.focusedId) ? state.focusedId : visibleIds[0];
  const anchorId =
    state.anchorId && visibleIds.includes(state.anchorId) ? state.anchorId : focusedId;
  return {
    selectedIds: dedupeIds(visibleIds),
    focusedId,
    anchorId,
  };
}

/**
 * Resolve right-click / context-menu targets for `targetId`:
 * - If `targetId` is inside the valid selected set, preserve the selection and return all valid
 *   selected IDs ordered according to `orderedValidIds` (`isBatch` is true when > 1 item).
 * - If `targetId` is NOT inside the selected set, clear multi-selection, focus `targetId` alone,
 *   and return `[targetId]` with `isBatch: false`.
 */
export function resolveOrderedContextMenu(
  state: OrderedSelection,
  orderedValidIds: readonly string[],
  targetId: string,
): OrderedContextMenuResult {
  const selectedSet = new Set(state.selectedIds);
  const validSelected = dedupeIds(orderedValidIds.filter((id) => selectedSet.has(id)));

  if (validSelected.includes(targetId)) {
    return {
      selection: {
        selectedIds: validSelected,
        focusedId: targetId,
        anchorId:
          state.anchorId && orderedValidIds.includes(state.anchorId) ? state.anchorId : targetId,
      },
      targetIds: validSelected,
      isBatch: validSelected.length > 1,
    };
  }

  return {
    selection: {
      selectedIds: [],
      focusedId: targetId,
      anchorId: targetId,
    },
    targetIds: [targetId],
    isBatch: false,
  };
}

/**
 * Prune stale IDs that no longer exist in `validIds`. Returns the same object reference if unchanged.
 */
export function pruneOrderedSelection(
  state: OrderedSelection,
  validIds: readonly string[],
): OrderedSelection {
  const validSet = new Set(validIds);
  const nextSelected = state.selectedIds.filter((id) => validSet.has(id));
  const nextFocused = state.focusedId && validSet.has(state.focusedId) ? state.focusedId : null;
  const nextAnchor = state.anchorId && validSet.has(state.anchorId) ? state.anchorId : null;
  if (
    nextSelected.length === state.selectedIds.length &&
    nextFocused === state.focusedId &&
    nextAnchor === state.anchorId
  ) {
    return state;
  }
  return {
    selectedIds: nextSelected,
    focusedId: nextFocused,
    anchorId: nextAnchor,
  };
}
