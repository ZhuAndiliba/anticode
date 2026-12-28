import {
  AlertTriangle,
  ArrowUp,
  Check,
  ChevronRight,
  Eye,
  EyeOff,
  Folder,
  FolderOpen,
  FolderSymlink,
  HardDrive,
  Home,
  Lock,
  Pencil,
  RefreshCw,
  Search,
  X,
} from "lucide-solid";
import { For, Show, createEffect, createMemo, createSignal, onCleanup } from "solid-js";
import type { Host } from "../types";
import { commonText, remoteDirPickerText as zh } from "../locales/zh-CN";
import {
  buildDirCacheKey,
  buildRemoteBreadcrumbs,
  classifyRemoteBrowseError,
  filterAndSortDirEntries,
  isRemotePathSelected,
  moveListFocusIndex,
  normalizeRemotePath,
  remotePathBasename,
  remotePathComparisonKey,
  removeSelectedRemotePath,
  toggleSelectedRemotePath,
  type HostDirEntry,
  type HostDirListing,
  type RemoteBrowseErrorInfo,
} from "../lib/remoteDirPicker";
import { listHostDirectories } from "../lib/workspaceApi";
import { Badge, Button, EmptyState, ICON_SIZE, IconButton, Input, ModalShell, Pill } from "./ui";
import "./RemoteDirPickerModal.css";

export type RemoteDirPickerModalProps = {
  open: boolean;
  host: Host | null;
  existingPaths: readonly string[];
  initialPath?: string;
  runWithHostKeyRetry?: <T>(action: () => Promise<T>) => Promise<T>;
  onClose: () => void;
  onConfirm: (paths: string[]) => void | Promise<void>;
  onSwitchToManual?: () => void;
};

type LoadDirectoryOptions = {
  includeHidden?: boolean;
  bypassCache?: boolean;
  allowAutoFallback?: boolean;
};

export function RemoteDirPickerModal(props: RemoteDirPickerModalProps) {
  const [listing, setListing] = createSignal<HostDirListing | null>(null);
  const [loading, setLoading] = createSignal(false);
  const [submitting, setSubmitting] = createSignal(false);
  const [errorInfo, setErrorInfo] = createSignal<RemoteBrowseErrorInfo | null>(null);
  const [fallbackNotice, setFallbackNotice] = createSignal("");
  const [showHidden, setShowHidden] = createSignal(false);
  const [searchQuery, setSearchQuery] = createSignal("");
  const [editingPath, setEditingPath] = createSignal(false);
  const [pathDraft, setPathDraft] = createSignal("");
  const [selectedPaths, setSelectedPaths] = createSignal<string[]>([]);
  const [focusedIndex, setFocusedIndex] = createSignal(-1);
  const [lastRequestedPath, setLastRequestedPath] = createSignal<string | null>(null);

  let pathInputRef: HTMLInputElement | undefined;
  let editPathBtnRef: HTMLButtonElement | undefined;
  let breadcrumbsScrollRef: HTMLDivElement | undefined;
  let filterInputRef: HTMLInputElement | undefined;
  let listRef: HTMLDivElement | undefined;
  let requestSeq = 0;
  let openHostKey = "";
  let lastRowClick: { pathKey: string; prevSelected: string[]; at: number } | null = null;
  const dirCache = new Map<string, HostDirListing>();

  onCleanup(() => {
    requestSeq++;
    dirCache.clear();
  });

  const modalTitle = createMemo(() => {
    const kind = props.host?.kind;
    if (kind === "wsl") return zh.titleWsl;
    if (kind === "local") return zh.titleRemoteLocal;
    return zh.titleSsh;
  });

  const currentPath = createMemo(() => listing()?.currentPath ?? "");
  const homePath = createMemo(() => listing()?.homePath ?? "");
  const parentPath = createMemo(() => listing()?.parentPath ?? null);
  const quickRoots = createMemo(() => {
    const roots = listing()?.quickRoots ?? [];
    return roots.length > 0 ? roots : ["/"];
  });

  const breadcrumbs = createMemo(() => buildRemoteBreadcrumbs(currentPath(), homePath()));

  const visibleEntries = createMemo(() =>
    filterAndSortDirEntries(listing()?.entries ?? [], searchQuery(), showHidden()),
  );

  const isAtHome = createMemo(() => {
    const cur = currentPath();
    const home = homePath();
    return Boolean(cur && home) && remotePathComparisonKey(cur) === remotePathComparisonKey(home);
  });

  const isCurrentDirExisting = createMemo(() =>
    Boolean(currentPath()) && isRemotePathSelected(props.existingPaths, currentPath()),
  );

  const isCurrentDirSelected = createMemo(() =>
    Boolean(currentPath()) && isRemotePathSelected(selectedPaths(), currentPath()),
  );

  function runRequest<T>(action: () => Promise<T>): Promise<T> {
    return props.runWithHostKeyRetry ? props.runWithHostKeyRetry(action) : action();
  }

  async function loadDirectory(
    rawTargetPath: string | null,
    options: LoadDirectoryOptions = {},
  ) {
    const host = props.host;
    if (!host) return;

    const includeHidden = options.includeHidden ?? showHidden();
    const cleanedTarget = rawTargetPath ? normalizeRemotePath(rawTargetPath) : null;
    const targetForApi = cleanedTarget || null;
    const cacheKey = buildDirCacheKey(host.alias, targetForApi, includeHidden);

    setLastRequestedPath(targetForApi);

    if (!options.bypassCache) {
      const cached = dirCache.get(cacheKey);
      if (cached) {
        requestSeq++;
        setListing(cached);
        setErrorInfo(null);
        setLoading(false);
        setEditingPath(false);
        setSearchQuery("");
        setFocusedIndex(-1);
        queueMicrotask(() => {
          if (listRef) listRef.scrollTop = 0;
        });
        return;
      }
    }

    const seq = ++requestSeq;
    setLoading(true);
    setErrorInfo(null);
    if (!options.allowAutoFallback) {
      setFallbackNotice("");
    }

    try {
      const result = await runRequest(() =>
        listHostDirectories({
          host: host.alias,
          path: targetForApi,
          includeHidden,
        }),
      );
      if (seq !== requestSeq || !props.open) return;

      dirCache.set(cacheKey, result);
      const resolvedKey = buildDirCacheKey(host.alias, result.currentPath, includeHidden);
      dirCache.set(resolvedKey, result);

      setListing(result);
      setErrorInfo(null);
      setEditingPath(false);
      setSearchQuery("");
      setFocusedIndex(-1);
      queueMicrotask(() => {
        if (listRef) listRef.scrollTop = 0;
      });
    } catch (err) {
      if (seq !== requestSeq || !props.open) return;
      const classified = classifyRemoteBrowseError(err);

      if (options.allowAutoFallback && targetForApi && classified.canFallbackHome) {
        try {
          const fallbackResult = await runRequest(() =>
            listHostDirectories({
              host: host.alias,
              path: null,
              includeHidden,
            }),
          );
          if (seq !== requestSeq || !props.open) return;
          const homeKey = buildDirCacheKey(host.alias, null, includeHidden);
          const resolvedHomeKey = buildDirCacheKey(
            host.alias,
            fallbackResult.currentPath,
            includeHidden,
          );
          dirCache.set(homeKey, fallbackResult);
          dirCache.set(resolvedHomeKey, fallbackResult);
          setListing(fallbackResult);
          setErrorInfo(null);
          setFallbackNotice(zh.fallbackHomeNotice(targetForApi));
          setEditingPath(false);
          setSearchQuery("");
          setFocusedIndex(-1);
          queueMicrotask(() => {
            if (listRef) listRef.scrollTop = 0;
          });
          return;
        } catch (fallbackErr) {
          if (seq !== requestSeq || !props.open) return;
          setErrorInfo(classifyRemoteBrowseError(fallbackErr));
          return;
        }
      }

      setErrorInfo(classified);
    } finally {
      if (seq === requestSeq) {
        setLoading(false);
      }
    }
  }

  createEffect(() => {
    const isOpen = props.open;
    const host = props.host;
    if (!isOpen || !host) {
      requestSeq++;
      openHostKey = "";
      lastRowClick = null;
      dirCache.clear();
      setListing(null);
      setLoading(false);
      setSubmitting(false);
      setErrorInfo(null);
      setFallbackNotice("");
      setSearchQuery("");
      setEditingPath(false);
      setPathDraft("");
      setSelectedPaths([]);
      setFocusedIndex(-1);
      setLastRequestedPath(null);
      return;
    }

    const nextKey = `${host.alias}::${props.initialPath ?? ""}`;
    if (nextKey === openHostKey) return;
    openHostKey = nextKey;

    dirCache.clear();
    lastRowClick = null;
    setListing(null);
    setErrorInfo(null);
    setFallbackNotice("");
    setSearchQuery("");
    setEditingPath(false);
    setPathDraft("");
    setSelectedPaths([]);
    setFocusedIndex(-1);
    setSubmitting(false);

    const startTarget = props.initialPath?.trim() ? normalizeRemotePath(props.initialPath) : null;
    void loadDirectory(startTarget, {
      includeHidden: showHidden(),
      bypassCache: true,
      allowAutoFallback: Boolean(startTarget),
    });
  });

  createEffect(() => {
    const idx = focusedIndex();
    const total = visibleEntries().length;
    if (idx >= total) {
      setFocusedIndex(total > 0 ? total - 1 : -1);
    }
  });

  createEffect(() => {
    const path = currentPath();
    if (!path || editingPath()) return;
    queueMicrotask(() => {
      if (breadcrumbsScrollRef) {
        breadcrumbsScrollRef.scrollLeft = breadcrumbsScrollRef.scrollWidth;
      }
    });
  });

  function beginPathEdit() {
    if (loading() || submitting()) return;
    setPathDraft(currentPath() || lastRequestedPath() || homePath() || "/");
    setEditingPath(true);
    queueMicrotask(() => {
      pathInputRef?.focus();
      pathInputRef?.select();
    });
  }

  function cancelPathEdit() {
    setEditingPath(false);
    queueMicrotask(() => editPathBtnRef?.focus());
  }

  function submitPathEdit(event?: Event) {
    event?.preventDefault();
    if (loading() || submitting()) return;
    const raw = pathDraft().trim();
    if (!raw) {
      cancelPathEdit();
      return;
    }
    setEditingPath(false);
    void loadDirectory(raw, { allowAutoFallback: false });
  }

  function handleToggleHidden() {
    if (loading() || submitting()) return;
    const next = !showHidden();
    setShowHidden(next);
    const target = currentPath() || lastRequestedPath();
    void loadDirectory(target, { includeHidden: next, allowAutoFallback: false });
  }

  function handleToggleCurrentDir() {
    const cur = currentPath();
    if (!cur || submitting()) return;
    const res = toggleSelectedRemotePath(selectedPaths(), props.existingPaths, cur);
    if (res.action === "added" || res.action === "removed") {
      setSelectedPaths(res.paths);
    }
  }

  function handleTogglePath(targetPath: string) {
    if (submitting()) return;
    const res = toggleSelectedRemotePath(selectedPaths(), props.existingPaths, targetPath);
    if (res.action === "added" || res.action === "removed") {
      setSelectedPaths(res.paths);
    }
  }

  function handleRowClick(entry: HostDirEntry, idx: number, event: MouseEvent) {
    if (submitting()) return;
    setFocusedIndex(idx);
    const key = remotePathComparisonKey(entry.path);
    const now = Date.now();
    if (event.detail <= 1) {
      lastRowClick = { pathKey: key, prevSelected: selectedPaths().slice(), at: now };
    }
    handleTogglePath(entry.path);
  }

  function handleRowDoubleClick(entry: HostDirEntry) {
    if (loading() || submitting() || !entry.readable) return;
    const key = remotePathComparisonKey(entry.path);
    if (lastRowClick && lastRowClick.pathKey === key && Date.now() - lastRowClick.at < 500) {
      setSelectedPaths(lastRowClick.prevSelected);
    }
    lastRowClick = null;
    void loadDirectory(entry.path, { allowAutoFallback: false });
  }

  function handleEnterDir(entry: HostDirEntry) {
    if (loading() || submitting() || !entry.readable) return;
    lastRowClick = null;
    void loadDirectory(entry.path, { allowAutoFallback: false });
  }

  function scrollRowIntoView(index: number) {
    if (!listRef || index < 0) return;
    const row = listRef.querySelector<HTMLElement>(`[data-rdp-row-index="${index}"]`);
    row?.scrollIntoView({ block: "nearest" });
  }

  function handleListKeyDown(event: KeyboardEvent) {
    if (event.isComposing || event.keyCode === 229 || editingPath() || submitting()) return;
    const target = event.target as HTMLElement | null;
    if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA")) return;

    const entries = visibleEntries();

    if (event.key === "ArrowDown") {
      event.preventDefault();
      const next = moveListFocusIndex(focusedIndex(), entries.length, 1);
      setFocusedIndex(next);
      scrollRowIntoView(next);
      return;
    }

    if (event.key === "ArrowUp") {
      event.preventDefault();
      const next = moveListFocusIndex(focusedIndex(), entries.length, -1);
      setFocusedIndex(next);
      scrollRowIntoView(next);
      return;
    }

    if (event.key === " ") {
      const idx = focusedIndex();
      if (idx >= 0 && idx < entries.length) {
        event.preventDefault();
        handleTogglePath(entries[idx].path);
      }
      return;
    }

    if (event.key === "Enter" || event.key === "ArrowRight") {
      const idx = focusedIndex();
      if (idx >= 0 && idx < entries.length && entries[idx].readable && !loading()) {
        event.preventDefault();
        handleEnterDir(entries[idx]);
      }
      return;
    }

    if (event.key === "Backspace" || event.key === "ArrowLeft") {
      const up = parentPath();
      if (up && !loading()) {
        event.preventDefault();
        void loadDirectory(up, { allowAutoFallback: false });
      }
    }
  }

  async function handleConfirmSelection() {
    const picked = selectedPaths().slice();
    if (picked.length === 0 || submitting()) return;
    setSubmitting(true);
    try {
      await props.onConfirm(picked);
    } finally {
      setSubmitting(false);
    }
  }

  function handleSwitchToManual() {
    if (submitting()) return;
    if (props.onSwitchToManual) {
      props.onSwitchToManual();
    } else {
      props.onClose();
    }
  }

  const confirmLabel = createMemo(() => {
    const count = selectedPaths().length;
    if (count <= 1) return zh.confirmSingle;
    return zh.confirmCount(count);
  });

  return (
    <ModalShell
      open={Boolean(props.open && props.host)}
      size="lg"
      modalClass="ag-rdp-modal"
      bodyClass="ag-rdp-body"
      closeOnBackdrop={!submitting()}
      closeOnEscape={!editingPath() && !submitting()}
      onClose={() => {
        if (!submitting()) props.onClose();
      }}
      initialFocusRef={() => filterInputRef ?? listRef}
      ariaLabelledBy="ag-rdp-title"
      header={
        <div class="ag-rdp-header">
          <div class="ag-rdp-header-main">
            <FolderOpen size={ICON_SIZE.md} class="ag-rdp-header-icon" aria-hidden="true" />
            <h2 id="ag-rdp-title" class="ag-rdp-title">
              {modalTitle()}
            </h2>
            <Show when={props.host}>
              {(host) => <Pill tone="muted">{host().label}</Pill>}
            </Show>
          </div>
          <IconButton
            size="sm"
            variant="ghost"
            label={zh.close}
            disabled={submitting()}
            onClick={() => {
              if (!submitting()) props.onClose();
            }}
          >
            <X size={ICON_SIZE.sm} />
          </IconButton>
        </div>
      }
      footer={
        <div class="ag-rdp-footer">
          <div class="ag-rdp-footer-status">
            {selectedPaths().length > 0
              ? zh.selectedSummary(selectedPaths().length)
              : zh.footerHint}
          </div>
          <div class="ag-rdp-footer-actions">
            <Button
              size="md"
              variant="secondary"
              disabled={submitting()}
              onClick={() => {
                if (!submitting()) props.onClose();
              }}
            >
              {commonText.cancel}
            </Button>
            <Button
              size="md"
              variant="primary"
              loading={submitting()}
              disabled={selectedPaths().length === 0 || submitting()}
              onClick={() => void handleConfirmSelection()}
            >
              {confirmLabel()}
            </Button>
          </div>
        </div>
      }
    >
      <div class="ag-rdp-content">
        {/* Top navigation bar: quick buttons + breadcrumb / path input */}
        <div class="ag-rdp-nav-bar">
          <div class="ag-rdp-nav-actions">
            <IconButton
              size="sm"
              variant="secondary"
              label={zh.goUp}
              disabled={loading() || submitting() || !parentPath()}
              onClick={() => {
                const up = parentPath();
                if (up) void loadDirectory(up, { allowAutoFallback: false });
              }}
            >
              <ArrowUp size={ICON_SIZE.sm} />
            </IconButton>

            <IconButton
              size="sm"
              variant="secondary"
              label={zh.goHome}
              active={isAtHome()}
              disabled={loading() || submitting()}
              onClick={() =>
                void loadDirectory(homePath() || null, { allowAutoFallback: false })
              }
            >
              <Home size={ICON_SIZE.sm} />
            </IconButton>

            <Show
              when={quickRoots().length > 1}
              fallback={
                <IconButton
                  size="sm"
                  variant="secondary"
                  label={zh.goRoot}
                  active={
                    Boolean(currentPath())
                    && remotePathComparisonKey(currentPath())
                      === remotePathComparisonKey(quickRoots()[0])
                  }
                  disabled={loading() || submitting()}
                  onClick={() =>
                    void loadDirectory(quickRoots()[0] ?? "/", { allowAutoFallback: false })
                  }
                >
                  <HardDrive size={ICON_SIZE.sm} />
                </IconButton>
              }
            >
              <div class="ag-rdp-root-pills">
                <For each={quickRoots()}>
                  {(root) => {
                    const active = () =>
                      Boolean(currentPath())
                      && remotePathComparisonKey(currentPath()).startsWith(
                        remotePathComparisonKey(root),
                      );
                    return (
                      <Button
                        size="sm"
                        variant="secondary"
                        class="ag-rdp-root-btn"
                        active={active()}
                        disabled={loading() || submitting()}
                        title={zh.switchRoot(root)}
                        onClick={() =>
                          void loadDirectory(root, { allowAutoFallback: false })
                        }
                      >
                        {root}
                      </Button>
                    );
                  }}
                </For>
              </div>
            </Show>

            <IconButton
              size="sm"
              variant="secondary"
              label={zh.refresh}
              disabled={loading() || submitting()}
              onClick={() =>
                void loadDirectory(currentPath() || lastRequestedPath(), {
                  bypassCache: true,
                  allowAutoFallback: false,
                })
              }
            >
              <RefreshCw
                size={ICON_SIZE.sm}
                class={loading() ? "ag-rdp-spin" : undefined}
              />
            </IconButton>
          </div>

          <Show
            when={editingPath()}
            fallback={
              <div
                class="ag-rdp-breadcrumbs-bar"
                role="navigation"
                aria-label={zh.breadcrumbsAria}
                onClick={(event) => {
                  if (event.target === event.currentTarget) {
                    beginPathEdit();
                  }
                }}
              >
                <div
                  ref={(el) => {
                    breadcrumbsScrollRef = el;
                  }}
                  class="ag-rdp-breadcrumbs-scroll"
                >
                  <Show
                    when={breadcrumbs().length > 0}
                    fallback={
                      <span class="ag-rdp-breadcrumb-placeholder">
                        {lastRequestedPath() || "~"}
                      </span>
                    }
                  >
                    <For each={breadcrumbs()}>
                      {(crumb, idx) => {
                        const isLast = () => idx() === breadcrumbs().length - 1;
                        return (
                          <>
                            <Show when={idx() > 0}>
                              <ChevronRight
                                size={ICON_SIZE.xs}
                                class="ag-rdp-crumb-sep"
                                aria-hidden="true"
                              />
                            </Show>
                            <button
                              type="button"
                              class="ag-rdp-crumb"
                              classList={{ "is-current": isLast() }}
                              disabled={loading() || submitting()}
                              title={crumb.path}
                              onClick={() => {
                                if (!isLast()) {
                                  void loadDirectory(crumb.path, {
                                    allowAutoFallback: false,
                                  });
                                }
                              }}
                            >
                              {crumb.label}
                            </button>
                          </>
                        );
                      }}
                    </For>
                  </Show>
                </div>
                <IconButton
                  ref={(el) => {
                    editPathBtnRef = el;
                  }}
                  size="sm"
                  variant="ghost"
                  label={zh.editPath}
                  disabled={loading() || submitting()}
                  onClick={beginPathEdit}
                >
                  <Pencil size={ICON_SIZE.xs} />
                </IconButton>
              </div>
            }
          >
            <form class="ag-rdp-path-form" onSubmit={submitPathEdit}>
              <Input
                ref={(el) => {
                  pathInputRef = el;
                }}
                size="sm"
                class="ag-rdp-path-input"
                aria-label={zh.pathInputAria}
                placeholder={zh.pathInputPlaceholder}
                value={pathDraft()}
                disabled={loading() || submitting()}
                onInput={(event) => setPathDraft(event.currentTarget.value)}
                onKeyDown={(event) => {
                  if (event.key === "Escape" && !event.isComposing) {
                    event.preventDefault();
                    cancelPathEdit();
                  }
                }}
              />
              <Button
                type="submit"
                size="sm"
                variant="secondary"
                disabled={loading() || submitting() || !pathDraft().trim()}
              >
                {zh.goPath}
              </Button>
              <IconButton
                size="sm"
                variant="ghost"
                label={zh.cancelPathEdit}
                disabled={submitting()}
                onClick={cancelPathEdit}
              >
                <X size={ICON_SIZE.xs} />
              </IconButton>
            </form>
          </Show>
        </div>

        {/* Secondary toolbar: search filter + hidden toggle + select current dir */}
        <div class="ag-rdp-filter-bar">
          <div class="ag-rdp-search-wrap">
            <Search size={ICON_SIZE.sm} class="ag-rdp-search-icon" aria-hidden="true" />
            <Input
              ref={(el) => {
                filterInputRef = el;
              }}
              size="sm"
              class="ag-rdp-search-input"
              aria-label={zh.filterAria}
              placeholder={zh.filterPlaceholder}
              value={searchQuery()}
              disabled={submitting()}
              onInput={(event) => {
                setSearchQuery(event.currentTarget.value);
                setFocusedIndex(-1);
              }}
            />
            <Show when={searchQuery()}>
              <IconButton
                size="sm"
                variant="ghost"
                class="ag-rdp-search-clear"
                label={zh.clearFilter}
                onClick={() => {
                  setSearchQuery("");
                  filterInputRef?.focus();
                }}
              >
                <X size={ICON_SIZE.xs} />
              </IconButton>
            </Show>
          </div>

          <div class="ag-rdp-filter-actions">
            <Button
              size="sm"
              variant="ghost"
              active={showHidden()}
              disabled={loading() || submitting()}
              aria-pressed={showHidden()}
              onClick={handleToggleHidden}
            >
              <Show when={showHidden()} fallback={<Eye size={ICON_SIZE.sm} />}>
                <EyeOff size={ICON_SIZE.sm} />
              </Show>
              {showHidden() ? zh.hideHidden : zh.showHidden}
            </Button>

            <Show when={currentPath()}>
              <Button
                size="sm"
                variant="secondary"
                active={isCurrentDirSelected()}
                disabled={loading() || submitting() || isCurrentDirExisting()}
                onClick={handleToggleCurrentDir}
              >
                <Show when={isCurrentDirSelected()}>
                  <Check size={ICON_SIZE.xs} />
                </Show>
                {isCurrentDirExisting()
                  ? zh.currentDirAlreadyAdded
                  : isCurrentDirSelected()
                    ? zh.selectedCurrentDir
                    : zh.selectCurrentDir}
              </Button>
            </Show>
          </div>
        </div>

        {/* Notices: auto fallback & truncation */}
        <Show when={fallbackNotice()}>
          <div class="ag-rdp-notice ag-rdp-notice--info" role="status">
            <span class="ag-rdp-notice-text">{fallbackNotice()}</span>
            <IconButton
              size="sm"
              variant="ghost"
              label={commonText.dismissNotice}
              onClick={() => setFallbackNotice("")}
            >
              <X size={ICON_SIZE.xs} />
            </IconButton>
          </div>
        </Show>

        <Show when={listing()?.truncated && !errorInfo()}>
          <div class="ag-rdp-notice ag-rdp-notice--warn" role="status">
            <AlertTriangle size={ICON_SIZE.sm} class="ag-rdp-notice-icon" aria-hidden="true" />
            <span class="ag-rdp-notice-text">
              {zh.truncatedNotice(listing()?.limit ?? 1000)}
            </span>
          </div>
        </Show>

        {/* Single scrollable directory list */}
        <div
          ref={(el) => {
            listRef = el;
          }}
          class="ag-rdp-list-box"
          role="listbox"
          aria-label={zh.listAria}
          aria-multiselectable="true"
          tabIndex={0}
          onKeyDown={handleListKeyDown}
        >
          <Show when={loading()}>
            <div class="ag-rdp-loading-bar" aria-hidden="true">
              <div class="ag-progress-track">
                <div class="ag-progress-fill indeterminate" />
              </div>
            </div>
          </Show>

          <Show
            when={!errorInfo()}
            fallback={
              <EmptyState
                class="ag-rdp-empty"
                icon={<AlertTriangle size={ICON_SIZE.lg} />}
                title={errorInfo()?.cancelled ? zh.errorCancelledTitle : zh.errorTitle}
                description={
                  errorInfo()?.cancelled ? zh.errorCancelledDesc : errorInfo()?.message
                }
                actions={
                  <>
                    <Button
                      size="sm"
                      variant="primary"
                      onClick={() =>
                        void loadDirectory(lastRequestedPath(), {
                          bypassCache: true,
                          allowAutoFallback: false,
                        })
                      }
                    >
                      {zh.retry}
                    </Button>
                    <Show when={parentPath()}>
                      {(up) => (
                        <Button
                          size="sm"
                          variant="secondary"
                          onClick={() =>
                            void loadDirectory(up(), { allowAutoFallback: false })
                          }
                        >
                          {zh.goUp}
                        </Button>
                      )}
                    </Show>
                    <Button
                      size="sm"
                      variant="secondary"
                      onClick={() =>
                        void loadDirectory(homePath() || null, {
                          bypassCache: true,
                          allowAutoFallback: false,
                        })
                      }
                    >
                      {zh.goHome}
                    </Button>
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={handleSwitchToManual}
                    >
                      {zh.switchToManual}
                    </Button>
                  </>
                }
              />
            }
          >
            <Show
              when={!loading() || Boolean(listing())}
              fallback={
                <div class="ag-rdp-loading-state">
                  <div class="ag-rdp-loading-title">
                    {zh.loading(props.host?.label ?? "")}
                  </div>
                  <div class="ag-rdp-loading-hint">{zh.loadingHint}</div>
                </div>
              }
            >
              <Show
                when={visibleEntries().length > 0}
                fallback={
                  <Show
                    when={searchQuery().trim()}
                    fallback={
                      <EmptyState
                        class="ag-rdp-empty"
                        icon={<Folder size={ICON_SIZE.lg} />}
                        title={zh.emptyDirTitle}
                        description={zh.emptyDirDesc}
                        actions={
                          <Show when={currentPath() && !isCurrentDirExisting()}>
                            <Button
                              size="sm"
                              variant="secondary"
                              onClick={handleToggleCurrentDir}
                            >
                              {isCurrentDirSelected()
                                ? zh.selectedCurrentDir
                                : zh.selectCurrentDir}
                            </Button>
                          </Show>
                        }
                      />
                    }
                  >
                    <EmptyState
                      class="ag-rdp-empty"
                      icon={<Search size={ICON_SIZE.lg} />}
                      title={zh.emptyFilterTitle}
                      description={zh.emptyFilterDesc(searchQuery().trim())}
                      actions={
                        <Button
                          size="sm"
                          variant="secondary"
                          onClick={() => {
                            setSearchQuery("");
                            filterInputRef?.focus();
                          }}
                        >
                          {zh.clearFilter}
                        </Button>
                      }
                    />
                  </Show>
                }
              >
                <div class="ag-rdp-rows">
                  <For each={visibleEntries()}>
                    {(entry, idx) => {
                      const alreadyIn = () =>
                        isRemotePathSelected(props.existingPaths, entry.path);
                      const checked = () =>
                        isRemotePathSelected(selectedPaths(), entry.path);
                      const focused = () => focusedIndex() === idx();
                      return (
                        <div
                          data-rdp-row-index={idx()}
                          role="option"
                          aria-selected={checked() || alreadyIn()}
                          class="ag-rdp-row"
                          classList={{
                            "is-selected": checked(),
                            "is-existing": alreadyIn(),
                            "is-focused": focused(),
                            "is-hidden-dir": entry.isHidden,
                            "is-unreadable": !entry.readable,
                          }}
                          onClick={(event) => handleRowClick(entry, idx(), event)}
                          onDblClick={() => handleRowDoubleClick(entry)}
                        >
                          <button
                            type="button"
                            class="ag-rdp-checkbox"
                            classList={{
                              "is-checked": checked() || alreadyIn(),
                              "is-existing": alreadyIn(),
                            }}
                            disabled={alreadyIn() || submitting()}
                            aria-label={zh.toggleSelectAria(entry.name, checked())}
                            tabIndex={-1}
                            onClick={(event) => {
                              event.stopPropagation();
                              setFocusedIndex(idx());
                              handleTogglePath(entry.path);
                            }}
                          >
                            <Show when={checked() || alreadyIn()}>
                              <Check size={ICON_SIZE.xs} />
                            </Show>
                          </button>

                          <div class="ag-rdp-row-icon" aria-hidden="true">
                            <Show
                              when={entry.isSymlink}
                              fallback={<Folder size={ICON_SIZE.sm} />}
                            >
                              <FolderSymlink size={ICON_SIZE.sm} />
                            </Show>
                          </div>

                          <div class="ag-rdp-row-main" title={entry.path}>
                            <span class="ag-rdp-row-name">{entry.name}</span>
                            <div class="ag-rdp-row-badges">
                              <Show when={alreadyIn()}>
                                <Badge tone="muted">{zh.badgeAdded}</Badge>
                              </Show>
                              <Show when={entry.isSymlink}>
                                <Badge tone="muted">{zh.badgeSymlink}</Badge>
                              </Show>
                              <Show when={!entry.readable}>
                                <Badge tone="warn">
                                  <Lock size={ICON_SIZE.xs} />
                                  {zh.badgeUnreadable}
                                </Badge>
                              </Show>
                            </div>
                          </div>

                          <IconButton
                            size="sm"
                            variant="ghost"
                            class="ag-rdp-enter-btn"
                            label={
                              entry.readable
                                ? zh.enterFolderAria(entry.name)
                                : zh.unreadableFolderTip
                            }
                            disabled={!entry.readable || loading() || submitting()}
                            onClick={(event) => {
                              event.stopPropagation();
                              handleEnterDir(entry);
                            }}
                          >
                            <ChevronRight size={ICON_SIZE.sm} />
                          </IconButton>
                        </div>
                      );
                    }}
                  </For>
                </div>
              </Show>
            </Show>
          </Show>
        </div>

        {/* Selected multi-directory pills (fixed-height strip prevents modal height jumps) */}
        <div class="ag-rdp-selected-strip">
          <Show
            when={selectedPaths().length > 0}
            fallback={<span class="ag-rdp-selected-empty">{zh.selectedEmpty}</span>}
          >
            <For each={selectedPaths()}>
              {(dirPath) => {
                const name = () => remotePathBasename(dirPath) || dirPath;
                return (
                  <Pill tone="accent" class="ag-rdp-selected-pill" title={dirPath}>
                    <Folder size={ICON_SIZE.xs} aria-hidden="true" />
                    <span class="ag-rdp-selected-pill-text">{name()}</span>
                    <button
                      type="button"
                      class="ag-rdp-selected-pill-remove"
                      aria-label={zh.removeSelectedAria(name())}
                      disabled={submitting()}
                      onClick={() =>
                        setSelectedPaths((prev) => removeSelectedRemotePath(prev, dirPath))
                      }
                    >
                      <X size={ICON_SIZE.xs} />
                    </button>
                  </Pill>
                );
              }}
            </For>
          </Show>
        </div>
      </div>
    </ModalShell>
  );
}
