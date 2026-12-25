import assert from "node:assert/strict";
import test from "node:test";
import {
  PROJECT_FILES_COMPACT_BREAKPOINT,
  applySidebarModeRequest,
  createInitialProjectFilesSearchLayoutState,
  isCompactProjectFilesWidth,
  onOpenFileInLayout,
  onRevealDirectoryInLayout,
  resolveProjectFilesPaneVisibility,
  returnToCompactSidebar,
  selectSidebarMode,
  showCompactEditor,
} from "./projectFilesSearchState.ts";

test("isCompactProjectFilesWidth only treats positive widths below breakpoint as compact", () => {
  assert.equal(isCompactProjectFilesWidth(0), false, "hidden/unmeasured width must not trigger compact mode");
  assert.equal(isCompactProjectFilesWidth(-10), false);
  assert.equal(isCompactProjectFilesWidth(Number.NaN), false);
  assert.equal(isCompactProjectFilesWidth(Number.POSITIVE_INFINITY), false);
  assert.equal(isCompactProjectFilesWidth(320), true);
  assert.equal(isCompactProjectFilesWidth(PROJECT_FILES_COMPACT_BREAKPOINT - 1), true);
  assert.equal(isCompactProjectFilesWidth(PROJECT_FILES_COMPACT_BREAKPOINT), false);
  assert.equal(isCompactProjectFilesWidth(860), false);
});

test("applySidebarModeRequest deduplicates by nonce and increments focus nonce for search", () => {
  const initial = createInitialProjectFilesSearchLayoutState();
  assert.equal(applySidebarModeRequest(initial, null), initial);
  assert.equal(applySidebarModeRequest(initial, undefined), initial);
  assert.equal(
    applySidebarModeRequest(initial, { mode: "search", nonce: Number.NaN }),
    initial,
  );

  const firstSearch = applySidebarModeRequest(initial, { mode: "search", nonce: 1 });
  assert.equal(firstSearch.sidebarMode, "search");
  assert.equal(firstSearch.compactPane, "sidebar");
  assert.equal(firstSearch.lastRequestNonce, 1);
  assert.equal(firstSearch.searchFocusNonce, 1);

  // Same nonce is ignored (identity preserved)
  assert.equal(applySidebarModeRequest(firstSearch, { mode: "tree", nonce: 1 }), firstSearch);

  // Repeat search shortcut with a new nonce re-focuses search even if already in search mode
  const inEditor = onOpenFileInLayout(firstSearch, "search", true);
  assert.equal(inEditor.compactPane, "editor");
  const repeatSearch = applySidebarModeRequest(inEditor, { mode: "search", nonce: 2 });
  assert.equal(repeatSearch.sidebarMode, "search");
  assert.equal(repeatSearch.compactPane, "sidebar");
  assert.equal(repeatSearch.openedFromSearch, false);
  assert.equal(repeatSearch.searchFocusNonce, 2);

  // Switching back to tree keeps searchFocusNonce unchanged
  const backToTree = applySidebarModeRequest(repeatSearch, { mode: "tree", nonce: 3 });
  assert.equal(backToTree.sidebarMode, "tree");
  assert.equal(backToTree.compactPane, "sidebar");
  assert.equal(backToTree.searchFocusNonce, 2);
});

test("selectSidebarMode switches between tree and search cleanly", () => {
  const initial = createInitialProjectFilesSearchLayoutState();
  assert.equal(selectSidebarMode(initial, "tree"), initial);

  const search = selectSidebarMode(initial, "search");
  assert.equal(search.sidebarMode, "search");
  assert.equal(search.compactPane, "sidebar");
  assert.equal(search.searchFocusNonce, 1);

  const reclickSearch = selectSidebarMode(search, "search");
  assert.equal(reclickSearch.sidebarMode, "search");
  assert.equal(reclickSearch.searchFocusNonce, 2);

  const tree = selectSidebarMode(reclickSearch, "tree");
  assert.equal(tree.sidebarMode, "tree");
  assert.equal(tree.searchFocusNonce, 2);
});

test("wide containers keep sidebar and editor side-by-side without back buttons", () => {
  const search = selectSidebarMode(createInitialProjectFilesSearchLayoutState(), "search");
  const afterOpen = onOpenFileInLayout(search, "search", false);
  assert.equal(afterOpen, search);

  const visibility = resolveProjectFilesPaneVisibility(afterOpen, 720);
  assert.deepEqual(visibility, {
    compact: false,
    showSidebar: true,
    showEditor: true,
    showResizeHandle: true,
    showBackToSearch: false,
    showBackToTree: false,
  });
});

test("compact containers focus search, switch to editor on match click, and return to search results", () => {
  const compactWidth = 460;
  let state = selectSidebarMode(createInitialProjectFilesSearchLayoutState(), "search");

  assert.deepEqual(resolveProjectFilesPaneVisibility(state, compactWidth), {
    compact: true,
    showSidebar: true,
    showEditor: false,
    showResizeHandle: false,
    showBackToSearch: false,
    showBackToTree: false,
  });

  // Opening a search match switches compact pane to editor and shows "back to search"
  state = onOpenFileInLayout(state, "search", true);
  assert.deepEqual(resolveProjectFilesPaneVisibility(state, compactWidth), {
    compact: true,
    showSidebar: false,
    showEditor: true,
    showResizeHandle: false,
    showBackToSearch: true,
    showBackToTree: false,
  });

  // Returning to compact sidebar restores search panel without resetting sidebarMode
  state = returnToCompactSidebar(state);
  assert.equal(state.sidebarMode, "search");
  assert.deepEqual(resolveProjectFilesPaneVisibility(state, compactWidth), {
    compact: true,
    showSidebar: true,
    showEditor: false,
    showResizeHandle: false,
    showBackToSearch: false,
    showBackToTree: false,
  });

  // Resizing wide while on editor restores dual-pane layout automatically
  state = showCompactEditor(state);
  assert.equal(resolveProjectFilesPaneVisibility(state, compactWidth).showBackToSearch, true);
  assert.deepEqual(resolveProjectFilesPaneVisibility(state, 640), {
    compact: false,
    showSidebar: true,
    showEditor: true,
    showResizeHandle: true,
    showBackToSearch: false,
    showBackToTree: false,
  });
});

test("compact containers support opening files from tree and revealing directories", () => {
  const compactWidth = 420;
  let state = createInitialProjectFilesSearchLayoutState("tree");

  state = onOpenFileInLayout(state, "tree", true);
  assert.deepEqual(resolveProjectFilesPaneVisibility(state, compactWidth), {
    compact: true,
    showSidebar: false,
    showEditor: true,
    showResizeHandle: false,
    showBackToSearch: false,
    showBackToTree: true,
  });

  // External file open while in search mode enters editor, and directory reveal switches back to tree sidebar
  state = selectSidebarMode(state, "search");
  state = onOpenFileInLayout(state, "external", true);
  assert.equal(state.compactPane, "editor");
  assert.equal(state.openedFromSearch, false);

  state = onRevealDirectoryInLayout(state);
  assert.equal(state.sidebarMode, "tree");
  assert.equal(state.compactPane, "sidebar");
  assert.equal(state.openedFromSearch, false);
});
