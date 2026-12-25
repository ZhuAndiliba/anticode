export type ProjectFilesSidebarMode = "tree" | "search";

export type ProjectFilesSidebarModeRequest = {
  mode: ProjectFilesSidebarMode;
  nonce: number;
};

export type ProjectFilesCompactPane = "sidebar" | "editor";

export type ProjectFilesOpenSource = "tree" | "search" | "external";

export const PROJECT_FILES_COMPACT_BREAKPOINT = 560;

export type ProjectFilesSearchLayoutState = {
  sidebarMode: ProjectFilesSidebarMode;
  compactPane: ProjectFilesCompactPane;
  lastRequestNonce: number | null;
  openedFromSearch: boolean;
  searchFocusNonce: number;
};

export type ProjectFilesPaneVisibility = {
  compact: boolean;
  showSidebar: boolean;
  showEditor: boolean;
  showResizeHandle: boolean;
  showBackToSearch: boolean;
  showBackToTree: boolean;
};

export function isCompactProjectFilesWidth(
  width: number,
  breakpoint = PROJECT_FILES_COMPACT_BREAKPOINT,
): boolean {
  return Number.isFinite(width) && width > 0 && width < breakpoint;
}

export function createInitialProjectFilesSearchLayoutState(
  initialMode: ProjectFilesSidebarMode = "tree",
): ProjectFilesSearchLayoutState {
  return {
    sidebarMode: initialMode,
    compactPane: "sidebar",
    lastRequestNonce: null,
    openedFromSearch: false,
    searchFocusNonce: 0,
  };
}

export function applySidebarModeRequest(
  state: ProjectFilesSearchLayoutState,
  request: ProjectFilesSidebarModeRequest | null | undefined,
): ProjectFilesSearchLayoutState {
  if (!request) return state;
  if (typeof request.nonce !== "number" || !Number.isFinite(request.nonce)) return state;
  if (request.nonce === state.lastRequestNonce) return state;
  if (request.mode !== "tree" && request.mode !== "search") return state;

  return {
    sidebarMode: request.mode,
    compactPane: "sidebar",
    lastRequestNonce: request.nonce,
    openedFromSearch: false,
    searchFocusNonce:
      request.mode === "search" ? state.searchFocusNonce + 1 : state.searchFocusNonce,
  };
}

export function selectSidebarMode(
  state: ProjectFilesSearchLayoutState,
  mode: ProjectFilesSidebarMode,
): ProjectFilesSearchLayoutState {
  if (
    mode === "tree" &&
    state.sidebarMode === "tree" &&
    state.compactPane === "sidebar" &&
    !state.openedFromSearch
  ) {
    return state;
  }

  return {
    ...state,
    sidebarMode: mode,
    compactPane: "sidebar",
    openedFromSearch: false,
    searchFocusNonce: mode === "search" ? state.searchFocusNonce + 1 : state.searchFocusNonce,
  };
}

export function onOpenFileInLayout(
  state: ProjectFilesSearchLayoutState,
  source: ProjectFilesOpenSource,
  compact: boolean,
): ProjectFilesSearchLayoutState {
  if (!compact) {
    if (!state.openedFromSearch) return state;
    return {
      ...state,
      openedFromSearch: false,
    };
  }

  const nextOpenedFromSearch = source === "search";
  if (state.compactPane === "editor" && state.openedFromSearch === nextOpenedFromSearch) {
    return state;
  }

  return {
    ...state,
    compactPane: "editor",
    openedFromSearch: nextOpenedFromSearch,
  };
}

export function onRevealDirectoryInLayout(
  state: ProjectFilesSearchLayoutState,
): ProjectFilesSearchLayoutState {
  if (state.sidebarMode === "tree" && state.compactPane === "sidebar" && !state.openedFromSearch) {
    return state;
  }

  return {
    ...state,
    sidebarMode: "tree",
    compactPane: "sidebar",
    openedFromSearch: false,
  };
}

export function returnToCompactSidebar(
  state: ProjectFilesSearchLayoutState,
): ProjectFilesSearchLayoutState {
  if (state.compactPane === "sidebar" && !state.openedFromSearch) {
    return state;
  }

  return {
    ...state,
    compactPane: "sidebar",
    openedFromSearch: false,
  };
}

export function showCompactEditor(
  state: ProjectFilesSearchLayoutState,
): ProjectFilesSearchLayoutState {
  if (state.compactPane === "editor") return state;

  return {
    ...state,
    compactPane: "editor",
    openedFromSearch: state.sidebarMode === "search",
  };
}

export function resolveProjectFilesPaneVisibility(
  state: ProjectFilesSearchLayoutState,
  width: number,
  breakpoint = PROJECT_FILES_COMPACT_BREAKPOINT,
): ProjectFilesPaneVisibility {
  const compact = isCompactProjectFilesWidth(width, breakpoint);
  if (!compact) {
    return {
      compact: false,
      showSidebar: true,
      showEditor: true,
      showResizeHandle: true,
      showBackToSearch: false,
      showBackToTree: false,
    };
  }

  const showSidebar = state.compactPane === "sidebar";
  const showEditor = state.compactPane === "editor";
  const showBackToSearch = showEditor && (state.openedFromSearch || state.sidebarMode === "search");
  const showBackToTree = showEditor && !showBackToSearch;

  return {
    compact: true,
    showSidebar,
    showEditor,
    showResizeHandle: false,
    showBackToSearch,
    showBackToTree,
  };
}
