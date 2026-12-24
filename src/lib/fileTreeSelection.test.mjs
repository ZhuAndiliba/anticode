import assert from "node:assert/strict";
import test from "node:test";
import {
  clearOrderedSelection,
  EMPTY_ORDERED_SELECTION,
  isToggleModifier,
  navigateOrderedSelection,
  pruneOrderedSelection,
  reorderTabs,
  resolveOrderedContextMenu,
  selectAllOrderedItems,
  selectOrderedItems,
  selectTreeItems,
  uncoveredTreeItems,
} from "./fileTreeSelection.ts";

test("moving editor tabs preserves identity and ignores missing or adjacent targets", () => {
  const [a, b, c] = [{ path: "a" }, { path: "b" }, { path: "c" }];
  const tabs = [a, b, c];
  assert.deepEqual(reorderTabs(tabs, a, c, true), [b, c, a]);
  assert.equal(reorderTabs(tabs, c, a, false)[0], c);
  assert.equal(reorderTabs(tabs, a, b, false), tabs);
  assert.equal(reorderTabs(tabs, a, { path: "c" }, false), tabs);
});

test("ranges follow the visible tree and additive selections keep their order", () => {
  const items = ["a", "a/file", "b", "z"].map((path) => ({ path, directory: path === "a" }));
  const [dir, child, file, last] = items;
  const selected = selectTreeItems([last], items, file, dir.path, true, true);
  assert.deepEqual(selected, [last, dir, child, file]);
  assert.deepEqual(selectTreeItems(selected, items, child, dir.path, false, true), [last, dir, file]);
  assert.deepEqual(uncoveredTreeItems([child, last, dir, last, file]), [last, dir, file]);
});

test("isToggleModifier detects Cmd or Ctrl", () => {
  assert.equal(isToggleModifier({ metaKey: true, ctrlKey: false }), true);
  assert.equal(isToggleModifier({ metaKey: false, ctrlKey: true }), true);
  assert.equal(isToggleModifier({ metaKey: false, ctrlKey: false }), false);
});

test("selectOrderedItems supports Cmd/Ctrl toggle and Shift anchor range selection", () => {
  const visible = ["c1", "c2", "c3", "c4", "c5"];

  // Cmd/Ctrl toggle adds individual items without dragging unrelated active item
  const s1 = selectOrderedItems(EMPTY_ORDERED_SELECTION, visible, "c2", { toggle: true });
  assert.deepEqual(s1, { selectedIds: ["c2"], focusedId: "c2", anchorId: "c2" });

  const s2 = selectOrderedItems(s1, visible, "c4", { toggle: true });
  assert.deepEqual(s2, { selectedIds: ["c2", "c4"], focusedId: "c4", anchorId: "c4" });

  // Toggling an already selected item removes it
  const s3 = selectOrderedItems(s2, visible, "c2", { toggle: true });
  assert.deepEqual(s3, { selectedIds: ["c4"], focusedId: "c2", anchorId: "c2" });

  // Shift range from current anchor (c2) to c5 replaces selection and keeps anchor stable
  const s4 = selectOrderedItems(s3, visible, "c5", { range: true });
  assert.deepEqual(s4, {
    selectedIds: ["c2", "c3", "c4", "c5"],
    focusedId: "c5",
    anchorId: "c2",
  });

  // Re-shifting to c1 reverses across the same anchor c2
  const s5 = selectOrderedItems(s4, visible, "c1", { range: true });
  assert.deepEqual(s5, {
    selectedIds: ["c1", "c2"],
    focusedId: "c1",
    anchorId: "c2",
  });

  // Shift range with defaultAnchorId works from an empty selection (e.g. open conversation)
  const s6 = selectOrderedItems(EMPTY_ORDERED_SELECTION, visible, "c4", {
    range: true,
    defaultAnchorId: "c2",
  });
  assert.deepEqual(s6, {
    selectedIds: ["c2", "c3", "c4"],
    focusedId: "c4",
    anchorId: "c2",
  });

  // Cmd/Ctrl + Shift unions the new range with existing selected items
  const s7 = selectOrderedItems(
    { selectedIds: ["c1"], focusedId: "c3", anchorId: "c3" },
    visible,
    "c5",
    { range: true, toggle: true },
  );
  assert.deepEqual(s7, {
    selectedIds: ["c1", "c3", "c4", "c5"],
    focusedId: "c5",
    anchorId: "c3",
  });
});

test("navigateOrderedSelection handles ArrowUp/Down, Home/End, and Shift+Arrow range extension", () => {
  const visible = ["c1", "c2", "c3", "c4"];

  // From empty focus: down -> first, up -> last
  assert.deepEqual(navigateOrderedSelection(EMPTY_ORDERED_SELECTION, visible, "down"), {
    selectedIds: [],
    focusedId: "c1",
    anchorId: "c1",
  });
  assert.deepEqual(navigateOrderedSelection(EMPTY_ORDERED_SELECTION, visible, "up"), {
    selectedIds: [],
    focusedId: "c4",
    anchorId: "c4",
  });

  // Plain ArrowDown advances and clamps at end; clears stale multi-selection
  const moved = navigateOrderedSelection(
    { selectedIds: ["c1", "c2"], focusedId: "c2", anchorId: "c1" },
    visible,
    "down",
  );
  assert.deepEqual(moved, { selectedIds: [], focusedId: "c3", anchorId: "c3" });

  // Shift+ArrowDown extends range from anchor c2 -> c3 -> c4
  const ext1 = navigateOrderedSelection(
    { selectedIds: [], focusedId: "c2", anchorId: "c2" },
    visible,
    "down",
    { extend: true },
  );
  assert.deepEqual(ext1, { selectedIds: ["c2", "c3"], focusedId: "c3", anchorId: "c2" });

  const ext2 = navigateOrderedSelection(ext1, visible, "down", { extend: true });
  assert.deepEqual(ext2, { selectedIds: ["c2", "c3", "c4"], focusedId: "c4", anchorId: "c2" });

  // Shift+ArrowUp shrinks back toward anchor, then reverses across anchor
  const ext3 = navigateOrderedSelection(ext2, visible, "up", { extend: true });
  assert.deepEqual(ext3, { selectedIds: ["c2", "c3"], focusedId: "c3", anchorId: "c2" });

  const ext4 = navigateOrderedSelection(
    navigateOrderedSelection(ext3, visible, "up", { extend: true }),
    visible,
    "up",
    { extend: true },
  );
  assert.deepEqual(ext4, { selectedIds: ["c1", "c2"], focusedId: "c1", anchorId: "c2" });

  // Home / End with preserveSelection keeps explicit checkboxes intact
  const endPreserved = navigateOrderedSelection(
    { selectedIds: ["c1", "c3"], focusedId: "c1", anchorId: "c1" },
    visible,
    "last",
    { preserveSelection: true },
  );
  assert.deepEqual(endPreserved, {
    selectedIds: ["c1", "c3"],
    focusedId: "c4",
    anchorId: "c4",
  });

  // selectOnMove selects the target item on plain navigation
  const singleMove = navigateOrderedSelection(
    { selectedIds: ["c2"], focusedId: "c2", anchorId: "c2" },
    visible,
    "first",
    { selectOnMove: true },
  );
  assert.deepEqual(singleMove, { selectedIds: ["c1"], focusedId: "c1", anchorId: "c1" });
});

test("clearOrderedSelection, selectAllOrderedItems, and pruneOrderedSelection work cleanly", () => {
  const visible = ["c1", "c2", "c3"];

  const all = selectAllOrderedItems({ selectedIds: [], focusedId: "c2", anchorId: null }, visible);
  assert.deepEqual(all, { selectedIds: ["c1", "c2", "c3"], focusedId: "c2", anchorId: "c2" });

  const cleared = clearOrderedSelection(all);
  assert.deepEqual(cleared, { selectedIds: [], focusedId: "c2", anchorId: "c2" });
  assert.equal(clearOrderedSelection(cleared), cleared);

  const pruned = pruneOrderedSelection(
    { selectedIds: ["c1", "c2", "c3"], focusedId: "c3", anchorId: "c2" },
    ["c1", "c2"],
  );
  assert.deepEqual(pruned, { selectedIds: ["c1", "c2"], focusedId: null, anchorId: "c2" });
  assert.equal(pruneOrderedSelection(pruned, ["c1", "c2"]), pruned);
});

test("resolveOrderedContextMenu preserves batch selection on hit and focuses single item on miss", () => {
  const visible = ["c1", "c2", "c3", "c4"];
  const multi = { selectedIds: ["c4", "c2"], focusedId: "c4", anchorId: "c2" };

  // Right-click inside selected set keeps batch selection ordered by visible list
  const hit = resolveOrderedContextMenu(multi, visible, "c2");
  assert.equal(hit.isBatch, true);
  assert.deepEqual(hit.targetIds, ["c2", "c4"]);
  assert.deepEqual(hit.selection, {
    selectedIds: ["c2", "c4"],
    focusedId: "c2",
    anchorId: "c2",
  });

  // Right-click outside selected set clears batch selection and focuses single item
  const miss = resolveOrderedContextMenu(multi, visible, "c3");
  assert.equal(miss.isBatch, false);
  assert.deepEqual(miss.targetIds, ["c3"]);
  assert.deepEqual(miss.selection, {
    selectedIds: [],
    focusedId: "c3",
    anchorId: "c3",
  });

  // Right-click on the only selected item yields non-batch single target
  const singleHit = resolveOrderedContextMenu(
    { selectedIds: ["c1"], focusedId: "c1", anchorId: "c1" },
    visible,
    "c1",
  );
  assert.equal(singleHit.isBatch, false);
  assert.deepEqual(singleHit.targetIds, ["c1"]);
});
