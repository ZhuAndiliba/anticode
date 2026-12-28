import {
  Check,
  Folder,
  FolderOpen,
  Pencil,
  Plus,
  Star,
  Trash2,
  X,
} from "lucide-solid";
import { For, Show, createEffect, createMemo, createSignal, onCleanup, untrack } from "solid-js";
import { Portal } from "solid-js/web";
import type { Host, Workspace } from "../types";
import { messages as t } from "../locales/zh-CN";
import { isRemoteWorkspaceConnected } from "../lib/backend";
import { isNativeDialogAvailable, pickLocalDirectories } from "../lib/nativeDialog";
import { resolveInitialBrowsePath } from "../lib/remoteDirPicker";
import {
  addWorkspaceDir,
  createWorkspace,
  removeWorkspaceDir,
  renameWorkspace,
  setWorkspacePrimaryDir,
} from "../lib/workspaceApi";
import {
  appendWorkspacePaths,
  buildExistingProjectOptions,
  cleanWorkspacePath,
  hasWorkspacePath,
  normalizeWorkspacePathKey,
  removeWorkspacePathItem,
  resolvePrimaryPath,
  suggestWorkspaceName,
  toggleWorkspacePath,
  workspacePathBasename,
  type ExistingProjectOption,
} from "../lib/workspaces";
import { RemoteDirPickerModal } from "./RemoteDirPickerModal";
import { Button, ICON_SIZE, IconButton, Input, ModalShell, Pill } from "./ui";
import "./WorkspaceModal.css";

export type WorkspaceModalMode =
  | { kind: "create"; host: Host; initialPath?: string }
  | { kind: "manage"; host: Host; workspace: Workspace; focusAddDir?: boolean };

export type WorkspaceModalProps = {
  mode: WorkspaceModalMode | null;
  existingWorkspaces?: Workspace[];
  runWithHostKeyRetry?: <T>(action: () => Promise<T>) => Promise<T>;
  onClose: () => void;
  onCreated?: (host: string, workspace: Workspace) => void | Promise<void>;
  onUpdated?: (host: string, workspace: Workspace) => void | Promise<void>;
  onRequestDelete?: (host: string, workspace: Workspace) => void | Promise<void>;
};

type PickerPosition = {
  left: number;
  width: number;
  maxHeight: number;
  top?: number;
  bottom?: number;
};

export function WorkspaceModal(props: WorkspaceModalProps) {
  const [nameDraft, setNameDraft] = createSignal("");
  const [createPaths, setCreatePaths] = createSignal<string[]>([]);
  const [createPrimary, setCreatePrimary] = createSignal("");
  const [manualInput, setManualInput] = createSignal("");
  const [manualOpen, setManualOpen] = createSignal(false);
  const [projectsMenuOpen, setProjectsMenuOpen] = createSignal(false);
  const [pickerPos, setPickerPos] = createSignal<PickerPosition | null>(null);
  const [triedSubmit, setTriedSubmit] = createSignal(false);
  const [busy, setBusy] = createSignal(false);
  const [browsingDir, setBrowsingDir] = createSignal(false);
  const [remotePickerOpen, setRemotePickerOpen] = createSignal(false);
  const [error, setError] = createSignal("");

  const nativeDialogAvailable = isNativeDialogAvailable();
  const isLocked = () => busy() || browsingDir();
  const isLocalHost = () => props.mode?.host.kind === "local" || props.mode?.host.alias === "local";
  const canPickLocal = () =>
    isLocalHost() && nativeDialogAvailable && !isRemoteWorkspaceConnected();
  const canBrowseRemote = () => Boolean(props.mode) && !canPickLocal();
  const hasAnyPicker = () => canPickLocal() || canBrowseRemote();
  const fileManagerName = t.dialog.fileManagerName();
  const remoteBrowseLabel = createMemo(() => {
    const kind = props.mode?.host.kind;
    if (kind === "wsl") return t.dialog.workspaceBrowseWsl;
    if (kind === "local") return t.dialog.workspaceBrowseRemoteHost;
    return t.dialog.workspaceBrowseRemote;
  });

  let nameInputRef: HTMLInputElement | undefined;
  let manualInputRef: HTMLInputElement | undefined;
  let projectsBtnRef: HTMLButtonElement | undefined;
  let projectsMenuRef: HTMLDivElement | undefined;
  let modalGeneration = 0;
  let browseToken = 0;
  let lastManagedSyncKey = "";
  let lastManagedWorkspaceId = "";

  onCleanup(() => {
    browseToken++;
  });

  createEffect(() => {
    const mode = props.mode;
    if (!mode) {
      modalGeneration++;
      browseToken++;
      lastManagedSyncKey = "";
      lastManagedWorkspaceId = "";
      setError("");
      setBusy(false);
      setBrowsingDir(false);
      setRemotePickerOpen(false);
      setTriedSubmit(false);
      setProjectsMenuOpen(false);
      setManualInput("");
      setManualOpen(false);
      return;
    }

    const hostSupportsPicker = untrack(hasAnyPicker);

    if (mode.kind === "create") {
      modalGeneration++;
      browseToken++;
      lastManagedSyncKey = "";
      lastManagedWorkspaceId = "";
      const initialCleaned = mode.initialPath ? cleanWorkspacePath(mode.initialPath) : "";
      const initialList = initialCleaned ? [initialCleaned] : [];
      setCreatePaths(initialList);
      setCreatePrimary(initialList[0] ?? "");
      setNameDraft("");
      setManualInput("");
      setManualOpen(!hostSupportsPicker);
      setProjectsMenuOpen(false);
      setRemotePickerOpen(false);
      setTriedSubmit(false);
      setError("");
      setBusy(false);
      setBrowsingDir(false);
    } else {
      const wsIdentity = `${mode.host.alias}::${mode.workspace.id}`;
      const syncKey = `${wsIdentity}::${mode.workspace.name}`;
      if (wsIdentity !== lastManagedWorkspaceId) {
        browseToken++;
        lastManagedWorkspaceId = wsIdentity;
        setBrowsingDir(false);
        setRemotePickerOpen(false);
        setManualInput("");
        setProjectsMenuOpen(false);
        setTriedSubmit(false);
        setManualOpen(!hostSupportsPicker || Boolean(mode.focusAddDir));
      } else if (mode.focusAddDir) {
        setManualOpen(true);
      }
      if (syncKey !== lastManagedSyncKey) {
        modalGeneration++;
        lastManagedSyncKey = syncKey;
        setNameDraft(mode.workspace.name);
        setError("");
        setBusy(false);
      }
      if (mode.focusAddDir) {
        queueMicrotask(() => manualInputRef?.focus());
      }
    }
  });

  const placeholderForHost = createMemo(() =>
    t.dialog.projectPathPlaceholder(props.mode?.host.kind),
  );

  const activePaths = createMemo(() => {
    const mode = props.mode;
    if (!mode) return [];
    return mode.kind === "create" ? createPaths() : mode.workspace.paths;
  });

  const activePrimaryPath = createMemo(() => {
    const mode = props.mode;
    if (!mode) return "";
    if (mode.kind === "create") {
      return resolvePrimaryPath(createPaths(), createPrimary());
    }
    return resolvePrimaryPath(mode.workspace.paths, mode.workspace.primaryPath);
  });

  const existingProjectOptions = createMemo<ExistingProjectOption[]>(() => {
    const mode = props.mode;
    if (!mode) return [];
    const excludeId = mode.kind === "manage" ? mode.workspace.id : undefined;
    return buildExistingProjectOptions(props.existingWorkspaces ?? [], excludeId);
  });

  const createSuggestedName = createMemo(() =>
    suggestWorkspaceName(createPaths(), activePrimaryPath(), t.dialog.workspaceNameHint),
  );

  const showManualInput = () => !hasAnyPicker() || manualOpen();

  function computePickerPosition() {
    if (!projectsBtnRef) return;
    const rect = projectsBtnRef.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const width = Math.min(340, Math.max(240, vw - 24));
    const left = Math.max(12, Math.min(rect.left, vw - width - 12));
    const spaceBelow = vh - rect.bottom - 12;
    const spaceAbove = rect.top - 12;
    if (spaceBelow >= 180 || spaceBelow >= spaceAbove) {
      setPickerPos({
        left,
        width,
        top: rect.bottom + 6,
        maxHeight: Math.max(120, Math.min(260, spaceBelow - 6)),
      });
    } else {
      setPickerPos({
        left,
        width,
        bottom: vh - rect.top + 6,
        maxHeight: Math.max(120, Math.min(260, spaceAbove - 6)),
      });
    }
  }

  createEffect(() => {
    if (!projectsMenuOpen()) return;
    computePickerPosition();

    const handlePointerDown = (event: MouseEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (projectsMenuRef?.contains(target) || projectsBtnRef?.contains(target)) return;
      setProjectsMenuOpen(false);
    };

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        setProjectsMenuOpen(false);
        projectsBtnRef?.focus();
      }
    };

    const handleViewportChange = () => {
      computePickerPosition();
    };

    window.addEventListener("mousedown", handlePointerDown, true);
    window.addEventListener("keydown", handleKeyDown, true);
    window.addEventListener("resize", handleViewportChange);
    onCleanup(() => {
      window.removeEventListener("mousedown", handlePointerDown, true);
      window.removeEventListener("keydown", handleKeyDown, true);
      window.removeEventListener("resize", handleViewportChange);
    });
  });

  function isPathPrimary(dirPath: string): boolean {
    const primaryKey = normalizeWorkspacePathKey(activePrimaryPath());
    return Boolean(primaryKey) && normalizeWorkspacePathKey(dirPath) === primaryKey;
  }

  function addCreatePathsLocal(incoming: readonly string[]) {
    const next = appendWorkspacePaths(createPaths(), incoming);
    setCreatePaths(next);
    setCreatePrimary((cur) => resolvePrimaryPath(next, cur));
    if (next.length > 0) {
      setTriedSubmit(false);
      setError("");
    }
  }

  async function addManagePathsRemote(incoming: readonly string[]) {
    const mode = props.mode;
    if (!mode || mode.kind !== "manage" || isLocked()) return;
    const existing = mode.workspace.paths;
    const toAdd = appendWorkspacePaths([], incoming).filter(
      (dir) => !hasWorkspacePath(existing, dir),
    );
    if (toAdd.length === 0) return;

    setBusy(true);
    setError("");
    const gen = modalGeneration;
    const targetHost = mode.host.alias;
    const targetWsId = mode.workspace.id;
    let latest: Workspace | null = null;
    try {
      for (const dir of toAdd) {
        const updated = await addWorkspaceDir(targetHost, targetWsId, dir);
        latest = updated;
        if (gen !== modalGeneration) break;
      }
      if (latest) {
        await props.onUpdated?.(targetHost, latest);
      }
    } catch (err) {
      if (latest) {
        await props.onUpdated?.(targetHost, latest);
      }
      if (gen === modalGeneration) setError(String(err));
    } finally {
      if (gen === modalGeneration) setBusy(false);
    }
  }

  async function handlePickFromFileManager() {
    const mode = props.mode;
    if (!mode || !canPickLocal() || isLocked()) return;
    setProjectsMenuOpen(false);
    const gen = modalGeneration;
    const token = ++browseToken;
    const targetWsId = mode.kind === "manage" ? mode.workspace.id : "";
    setBrowsingDir(true);
    let picked: string[] = [];
    try {
      picked = await pickLocalDirectories({
        title: t.dialog.browseProjectTitle,
        defaultPath: manualInput().trim() || activePrimaryPath() || undefined,
      });
    } finally {
      if (token === browseToken) {
        setBrowsingDir(false);
      }
    }

    if (token !== browseToken || gen !== modalGeneration || !props.mode) return;
    if (mode.kind === "manage" && (props.mode.kind !== "manage" || props.mode.workspace.id !== targetWsId)) {
      return;
    }
    if (picked.length === 0) return;

    if (mode.kind === "create") {
      addCreatePathsLocal(picked);
    } else {
      await addManagePathsRemote(picked);
    }
  }

  function handleOpenRemotePicker() {
    if (!canBrowseRemote() || isLocked()) return;
    setProjectsMenuOpen(false);
    setRemotePickerOpen(true);
  }

  async function handleConfirmRemotePicked(picked: string[]) {
    const mode = props.mode;
    setRemotePickerOpen(false);
    if (!mode || picked.length === 0) return;

    if (mode.kind === "create") {
      addCreatePathsLocal(picked);
    } else {
      await addManagePathsRemote(picked);
    }
  }

  async function handleToggleExistingProject(option: ExistingProjectOption) {
    const mode = props.mode;
    if (!mode || isLocked()) return;
    if (mode.kind === "create") {
      const next = toggleWorkspacePath(createPaths(), activePrimaryPath(), option.path);
      setCreatePaths(next.paths);
      setCreatePrimary(next.primaryPath);
      if (next.paths.length > 0) {
        setTriedSubmit(false);
        setError("");
      }
      return;
    }

    const alreadyIn = hasWorkspacePath(mode.workspace.paths, option.path);
    if (alreadyIn) {
      if (mode.workspace.paths.length <= 1) return;
      await handleRemoveDir(option.path);
    } else {
      await addManagePathsRemote([option.path]);
    }
  }

  async function handleCommitManualPath() {
    const mode = props.mode;
    const cleaned = cleanWorkspacePath(manualInput());
    if (!mode || !cleaned || isLocked()) return;

    if (mode.kind === "create") {
      addCreatePathsLocal([cleaned]);
      setManualInput("");
      queueMicrotask(() => manualInputRef?.focus());
      return;
    }

    if (hasWorkspacePath(mode.workspace.paths, cleaned)) {
      setManualInput("");
      return;
    }

    setBusy(true);
    setError("");
    const gen = modalGeneration;
    try {
      const updated = await addWorkspaceDir(mode.host.alias, mode.workspace.id, cleaned);
      if (gen === modalGeneration) setManualInput("");
      await props.onUpdated?.(mode.host.alias, updated);
      if (gen === modalGeneration) queueMicrotask(() => manualInputRef?.focus());
    } catch (err) {
      if (gen === modalGeneration) setError(String(err));
    } finally {
      if (gen === modalGeneration) setBusy(false);
    }
  }

  async function handleSetPrimary(dirPath: string) {
    const mode = props.mode;
    if (!mode || isLocked()) return;
    if (mode.kind === "create") {
      setCreatePrimary(dirPath);
      return;
    }
    setBusy(true);
    setError("");
    const gen = modalGeneration;
    try {
      const updated = await setWorkspacePrimaryDir(mode.host.alias, mode.workspace.id, dirPath);
      await props.onUpdated?.(mode.host.alias, updated);
    } catch (err) {
      if (gen === modalGeneration) setError(String(err));
    } finally {
      if (gen === modalGeneration) setBusy(false);
    }
  }

  async function handleRemoveDir(dirPath: string) {
    const mode = props.mode;
    if (!mode || isLocked()) return;
    if (mode.kind === "create") {
      const next = removeWorkspacePathItem(createPaths(), activePrimaryPath(), dirPath);
      setCreatePaths(next.paths);
      setCreatePrimary(next.primaryPath);
      return;
    }
    if (mode.workspace.paths.length <= 1) return;
    setBusy(true);
    setError("");
    const gen = modalGeneration;
    try {
      const updated = await removeWorkspaceDir(mode.host.alias, mode.workspace.id, dirPath);
      await props.onUpdated?.(mode.host.alias, updated);
    } catch (err) {
      if (gen === modalGeneration) setError(String(err));
    } finally {
      if (gen === modalGeneration) setBusy(false);
    }
  }

  async function handleCreateSubmit(event?: Event) {
    event?.preventDefault();
    const mode = props.mode;
    if (!mode || mode.kind !== "create" || isLocked()) return;

    const pendingManual = cleanWorkspacePath(manualInput());
    const finalPaths = pendingManual
      ? appendWorkspacePaths(createPaths(), [pendingManual])
      : createPaths();

    if (pendingManual) {
      setCreatePaths(finalPaths);
      setCreatePrimary((cur) => resolvePrimaryPath(finalPaths, cur));
      setManualInput("");
    }

    if (finalPaths.length === 0) {
      setTriedSubmit(true);
      setError("");
      return;
    }

    const chosenPrimary = resolvePrimaryPath(finalPaths, createPrimary());
    setBusy(true);
    setError("");
    const gen = modalGeneration;
    try {
      const created = await createWorkspace({
        host: mode.host.alias,
        paths: finalPaths,
        name: nameDraft().trim() || null,
        primaryPath: chosenPrimary,
      });
      await props.onCreated?.(mode.host.alias, created);
      if (gen === modalGeneration) props.onClose();
    } catch (err) {
      if (gen === modalGeneration) setError(String(err));
    } finally {
      if (gen === modalGeneration) setBusy(false);
    }
  }

  async function handleRenameSubmit(event: SubmitEvent) {
    event.preventDefault();
    const mode = props.mode;
    if (!mode || mode.kind !== "manage" || isLocked()) return;
    setBusy(true);
    setError("");
    const gen = modalGeneration;
    try {
      const updated = await renameWorkspace(mode.host.alias, mode.workspace.id, nameDraft());
      await props.onUpdated?.(mode.host.alias, updated);
    } catch (err) {
      if (gen === modalGeneration) setError(String(err));
    } finally {
      if (gen === modalGeneration) setBusy(false);
    }
  }

  const modalTitle = createMemo(() => {
    const mode = props.mode;
    if (!mode) return "";
    if (mode.kind === "manage") return t.dialog.manageWorkspaceTitle;
    return createPaths().length > 1
      ? t.dialog.createWorkspaceTitle
      : t.dialog.addProjectTitle;
  });

  const modalHostSuffix = createMemo(() => {
    const mode = props.mode;
    if (!mode) return "";
    if (mode.kind === "manage" || !isLocalHost()) return mode.host.label;
    return "";
  });

  const folderSectionDesc = createMemo(() => {
    const mode = props.mode;
    if (!mode) return "";
    if (mode.kind === "manage") return t.dialog.workspaceFoldersManageDesc(mode.host.label);
    return t.dialog.workspaceFoldersDesc;
  });

  const isFolderBoxInvalid = () =>
    props.mode?.kind === "create" && triedSubmit() && activePaths().length === 0;

  const manageNameDirty = createMemo(() => {
    const mode = props.mode;
    if (!mode || mode.kind !== "manage") return false;
    const ws = mode.workspace;
    return (
      nameDraft().trim() !== ws.name.trim() &&
      (nameDraft().trim().length > 0 || ws.name !== workspacePathBasename(ws.primaryPath))
    );
  });

  const renderFolderChecklist = () => {
    const isManage = () => props.mode?.kind === "manage";
    const dirs = activePaths;
    const isMulti = () => dirs().length > 1;

    return (
      <div class="ag-ws-section">
        <div class="ag-ws-section-head">
          <span class="ag-ws-label">
            {t.dialog.workspaceFoldersLabel}
            <Show when={dirs().length > 0}>
              <span class="ag-ws-count">({dirs().length})</span>
            </Show>
          </span>
          <Show when={isMulti()}>
            <span class="ag-ws-head-hint">{t.dialog.workspacePrimaryHint}</span>
          </Show>
        </div>

        <p class="ag-ws-hint">{folderSectionDesc()}</p>

        <div
          class="ag-ws-folder-box"
          classList={{ "is-invalid": isFolderBoxInvalid() }}
          role="list"
          aria-label={t.dialog.workspaceFoldersLabel}
        >
          <Show
            when={dirs().length > 0}
            fallback={
              <div
                class="ag-ws-folder-empty"
                classList={{ "is-error": isFolderBoxInvalid() }}
              >
                {isFolderBoxInvalid()
                  ? t.dialog.workspaceFoldersRequired
                  : canPickLocal()
                    ? t.dialog.workspaceFoldersEmptyLocal(fileManagerName)
                    : canBrowseRemote()
                      ? t.dialog.workspaceFoldersEmptyRemoteBrowse(remoteBrowseLabel())
                      : t.dialog.workspaceFoldersEmptyRemote}
              </div>
            }
          >
            <For each={dirs()}>
              {(dirPath) => {
                const primary = () => isPathPrimary(dirPath);
                const dirName = () => workspacePathBasename(dirPath) || dirPath;
                const removeDisabled = () => isLocked() || (isManage() && dirs().length <= 1);
                return (
                  <div
                    class="ag-ws-folder-row"
                    classList={{ "is-primary": isMulti() && primary() }}
                    role="listitem"
                  >
                    <Folder
                      size={ICON_SIZE.sm}
                      class="ag-ws-folder-icon"
                      classList={{ "is-primary": primary() }}
                    />
                    <div class="ag-ws-folder-info">
                      <div class="ag-ws-folder-title">
                        <span class="ag-ws-folder-name">{dirName()}</span>
                        <Show when={isMulti() && primary()}>
                          <Pill tone="accent" class="ag-ws-primary-pill">
                            <Star size={ICON_SIZE.xs} />
                            {t.dialog.workspacePrimaryBadge}
                          </Pill>
                        </Show>
                      </div>
                      <div class="ag-ws-folder-path" title={dirPath}>
                        {dirPath}
                      </div>
                    </div>
                    <div class="ag-ws-folder-actions">
                      <Show when={isMulti() && !primary()}>
                        <IconButton
                          size="sm"
                          variant="ghost"
                          label={t.dialog.workspaceSetPrimary}
                          disabled={isLocked()}
                          onClick={() => void handleSetPrimary(dirPath)}
                        >
                          <Star size={ICON_SIZE.sm} />
                        </IconButton>
                      </Show>
                      <IconButton
                        size="sm"
                        variant="ghost"
                        class="ag-ws-folder-remove"
                        label={
                          isManage() && dirs().length <= 1
                            ? t.dialog.workspaceKeepOneFolder
                            : t.dialog.workspaceRemoveFolder(dirName())
                        }
                        disabled={removeDisabled()}
                        onClick={() => void handleRemoveDir(dirPath)}
                      >
                        <X size={ICON_SIZE.sm} />
                      </IconButton>
                    </div>
                  </div>
                );
              }}
            </For>
          </Show>
        </div>

        <div class="ag-ws-folder-toolbar">
          <Button
            ref={(el) => {
              projectsBtnRef = el;
            }}
            size="sm"
            variant="secondary"
            active={projectsMenuOpen()}
            disabled={isLocked()}
            aria-haspopup="menu"
            aria-expanded={projectsMenuOpen()}
            onClick={() => setProjectsMenuOpen((open) => !open)}
          >
            <Plus size={ICON_SIZE.sm} />
            {t.dialog.workspaceAddFromProjects}
          </Button>

          <Show when={canPickLocal()}>
            <Button
              size="sm"
              variant="secondary"
              loading={browsingDir()}
              disabled={isLocked()}
              onClick={() => void handlePickFromFileManager()}
            >
              <FolderOpen size={ICON_SIZE.sm} />
              {t.dialog.workspaceAddFromFileManager(fileManagerName)}
            </Button>
          </Show>

          <Show when={canBrowseRemote()}>
            <Button
              size="sm"
              variant="secondary"
              disabled={isLocked()}
              onClick={handleOpenRemotePicker}
            >
              <FolderOpen size={ICON_SIZE.sm} />
              {remoteBrowseLabel()}
            </Button>
          </Show>

          <Show when={hasAnyPicker()}>
            <Button
              size="sm"
              variant="ghost"
              active={manualOpen()}
              disabled={isLocked()}
              onClick={() => {
                const next = !manualOpen();
                setManualOpen(next);
                if (next) queueMicrotask(() => manualInputRef?.focus());
              }}
            >
              <Pencil size={ICON_SIZE.xs} />
              {t.dialog.workspaceManualInputToggle}
            </Button>
          </Show>
        </div>

        <Show when={showManualInput()}>
          <div class="ag-ws-manual-row">
            <Input
              ref={(el) => {
                manualInputRef = el;
              }}
              size="md"
              id="ws-manual-path-input"
              placeholder={placeholderForHost()}
              value={manualInput()}
              disabled={isLocked()}
              onInput={(e) => setManualInput(e.currentTarget.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.isComposing) {
                  e.preventDefault();
                  void handleCommitManualPath();
                }
              }}
            />
            <Button
              size="md"
              variant="secondary"
              disabled={isLocked() || !manualInput().trim()}
              onClick={() => void handleCommitManualPath()}
            >
              {t.dialog.workspaceManualInputAdd}
            </Button>
          </div>
        </Show>

        <Show when={projectsMenuOpen() && pickerPos()}>
          {(pos) => (
            <Portal>
              <div
                ref={(el) => {
                  projectsMenuRef = el;
                }}
                class="ag-ws-picker-menu"
                role="menu"
                aria-label={t.dialog.workspaceAddFromProjects}
                style={{
                  left: `${pos().left}px`,
                  width: `${pos().width}px`,
                  "max-height": `${pos().maxHeight}px`,
                  ...(pos().top !== undefined ? { top: `${pos().top}px` } : {}),
                  ...(pos().bottom !== undefined ? { bottom: `${pos().bottom}px` } : {}),
                }}
              >
                <Show
                  when={existingProjectOptions().length > 0}
                  fallback={
                    <div class="ag-ws-picker-empty">{t.dialog.workspaceNoExistingProjects}</div>
                  }
                >
                  <For each={existingProjectOptions()}>
                    {(option) => {
                      const checked = () => hasWorkspacePath(dirs(), option.path);
                      const disabled = () =>
                        isLocked() || (isManage() && checked() && dirs().length <= 1);
                      return (
                        <button
                          type="button"
                          role="menuitemcheckbox"
                          aria-checked={checked()}
                          class="ag-ws-picker-item"
                          classList={{ "is-checked": checked() }}
                          disabled={disabled()}
                          title={option.path}
                          onClick={() => void handleToggleExistingProject(option)}
                        >
                          <Folder size={ICON_SIZE.sm} class="ag-ws-picker-icon" />
                          <span class="ag-ws-picker-label">{option.label}</span>
                          <Show when={checked()}>
                            <Check size={ICON_SIZE.sm} class="ag-ws-picker-check" />
                          </Show>
                        </button>
                      );
                    }}
                  </For>
                </Show>
              </div>
            </Portal>
          )}
        </Show>
      </div>
    );
  };

  return (
    <>
    <ModalShell
      open={Boolean(props.mode)}
      size="md"
      modalClass="ag-ws-modal"
      bodyClass="ag-ws-modal-body"
      closeOnBackdrop={!isLocked() && !remotePickerOpen()}
      closeOnEscape={!isLocked() && !projectsMenuOpen() && !remotePickerOpen()}
      onClose={() => {
        if (!isLocked() && !remotePickerOpen()) props.onClose();
      }}
      initialFocusRef={() => {
        const mode = props.mode;
        if (mode?.kind === "manage" && mode.focusAddDir) return manualInputRef ?? nameInputRef;
        return nameInputRef;
      }}
      header={
        <div class="ag-ws-header">
          <div class="ag-ws-header-main">
            <h2 id="ws-modal-title" class="ag-ws-title">
              {modalTitle()}
            </h2>
            <Show when={modalHostSuffix()}>
              <span class="ag-ws-title-sep" aria-hidden="true">·</span>
              <span class="ag-ws-title-suffix">{modalHostSuffix()}</span>
            </Show>
          </div>
          <IconButton
            size="sm"
            variant="ghost"
            label={t.dialog.close}
            disabled={isLocked()}
            onClick={() => {
              if (!isLocked()) props.onClose();
            }}
          >
            <X size={ICON_SIZE.sm} />
          </IconButton>
        </div>
      }
      ariaLabelledBy="ws-modal-title"
      footer={
        <Show
          when={props.mode?.kind === "create"}
          fallback={
            <div class="ag-ws-footer ag-ws-footer--manage">
              <Show when={props.onRequestDelete && props.mode?.kind === "manage"}>
                <Button
                  size="md"
                  variant="danger"
                  disabled={isLocked()}
                  onClick={() => {
                    const current = props.mode;
                    if (!current || current.kind !== "manage" || isLocked()) return;
                    props.onClose();
                    void props.onRequestDelete?.(current.host.alias, current.workspace);
                  }}
                >
                  <Trash2 size={ICON_SIZE.sm} />
                  {t.dialog.workspaceDelete}
                </Button>
              </Show>
              <div class="ag-ws-footer-end">
                <Button
                  size="md"
                  variant="primary"
                  disabled={isLocked()}
                  onClick={() => {
                    if (!isLocked()) props.onClose();
                  }}
                >
                  {t.dialog.workspaceDone}
                </Button>
              </div>
            </div>
          }
        >
          <div class="ag-ws-footer">
            <Button
              size="md"
              variant="secondary"
              disabled={isLocked()}
              onClick={() => {
                if (!isLocked()) props.onClose();
              }}
            >
              {t.dialog.cancel}
            </Button>
            <Button
              size="md"
              variant="primary"
              loading={busy()}
              disabled={isLocked()}
              onClick={() => void handleCreateSubmit()}
            >
              {createPaths().length > 1 ? t.dialog.createWorkspace : t.dialog.addFolder}
            </Button>
          </div>
        </Show>
      }
    >
      <Show when={props.mode}>
        {(mode) => (
          <div class="ag-ws-body">
            <Show
              when={mode().kind === "create"}
              fallback={
                <form class="ag-ws-section" onSubmit={(e) => void handleRenameSubmit(e)}>
                  <label class="ag-ws-label" for="ws-manage-name">
                    {t.dialog.workspaceNameLabel}
                  </label>
                  <div class="ag-ws-name-row">
                    <Input
                      ref={(el) => {
                        nameInputRef = el;
                      }}
                      size="md"
                      id="ws-manage-name"
                      value={nameDraft()}
                      placeholder={
                        mode().kind === "manage"
                          ? workspacePathBasename((mode() as Extract<WorkspaceModalMode, { kind: "manage" }>).workspace.primaryPath)
                          : t.dialog.workspaceNameHint
                      }
                      disabled={isLocked()}
                      onInput={(e) => setNameDraft(e.currentTarget.value)}
                    />
                    <Button
                      type="submit"
                      size="md"
                      variant="secondary"
                      disabled={isLocked() || !manageNameDirty()}
                    >
                      {t.dialog.workspaceSaveName}
                    </Button>
                  </div>
                </form>
              }
            >
              <form class="ag-ws-section" onSubmit={(e) => void handleCreateSubmit(e)}>
                <label class="ag-ws-label" for="ws-create-name">
                  {t.dialog.workspaceNameLabel}
                </label>
                <Input
                  ref={(el) => {
                    nameInputRef = el;
                  }}
                  size="md"
                  id="ws-create-name"
                  placeholder={createSuggestedName()}
                  value={nameDraft()}
                  disabled={isLocked()}
                  onInput={(e) => setNameDraft(e.currentTarget.value)}
                />
              </form>
            </Show>

            {renderFolderChecklist()}

            <Show when={error()}>
              <div class="ag-ws-error" role="alert">
                {error()}
              </div>
            </Show>
          </div>
        )}
      </Show>
    </ModalShell>

    <RemoteDirPickerModal
      open={Boolean(props.mode) && remotePickerOpen()}
      host={props.mode?.host ?? null}
      existingPaths={activePaths()}
      initialPath={resolveInitialBrowsePath(
        manualInput(),
        activePrimaryPath(),
        props.mode?.host.kind,
      )}
      runWithHostKeyRetry={props.runWithHostKeyRetry}
      onClose={() => setRemotePickerOpen(false)}
      onSwitchToManual={() => {
        setRemotePickerOpen(false);
        setManualOpen(true);
        queueMicrotask(() => manualInputRef?.focus());
      }}
      onConfirm={handleConfirmRemotePicked}
    />
    </>
  );
}
