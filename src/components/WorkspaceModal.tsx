import {
  Folder,
  FolderOpen,
  FolderPlus,
  Layers,
  Plus,
  Star,
  Trash2,
  X,
} from "lucide-solid";
import { For, Index, Show, createEffect, createMemo, createSignal, onCleanup } from "solid-js";
import type { Host, Workspace } from "../types";
import { commonText, messages as t } from "../locales/zh-CN";
import { isNativeDialogAvailable, pickLocalDirectory } from "../lib/nativeDialog";
import {
  addWorkspaceDir,
  createWorkspace,
  removeWorkspaceDir,
  renameWorkspace,
  setWorkspacePrimaryDir,
} from "../lib/workspaceApi";
import { isBackdropClick } from "../lib/dialog";
import { workspacePathBasename } from "../lib/workspaces";
import "./WorkspaceModal.css";

export type WorkspaceModalMode =
  | { kind: "create"; host: Host; initialPath?: string }
  | { kind: "manage"; host: Host; workspace: Workspace; focusAddDir?: boolean };

export type WorkspaceModalProps = {
  mode: WorkspaceModalMode | null;
  onClose: () => void;
  onCreated?: (host: string, workspace: Workspace) => void | Promise<void>;
  onUpdated?: (host: string, workspace: Workspace) => void | Promise<void>;
  onRequestDelete?: (host: string, workspace: Workspace) => void | Promise<void>;
};

export function WorkspaceModal(props: WorkspaceModalProps) {
  const [nameDraft, setNameDraft] = createSignal("");
  const [createPaths, setCreatePaths] = createSignal<string[]>([""]);
  const [primaryIdx, setPrimaryIdx] = createSignal(0);
  const [newDirInput, setNewDirInput] = createSignal("");
  const [busy, setBusy] = createSignal(false);
  const [browsingDir, setBrowsingDir] = createSignal(false);
  const [error, setError] = createSignal("");
  const nativeDialogAvailable = isNativeDialogAvailable();
  const isLocked = () => busy() || browsingDir();
  const isLocalHost = () => props.mode?.host.kind === "local" || props.mode?.host.alias === "local";

  let dialogRef: HTMLDialogElement | undefined;
  let addDirInputRef: HTMLInputElement | undefined;
  let addDirBrowseBtnRef: HTMLButtonElement | undefined;
  let firstPathInputRef: HTMLInputElement | undefined;
  const createInputRefs = new Map<number, HTMLInputElement>();
  const createBrowseBtnRefs = new Map<number, HTMLButtonElement>();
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
      return;
    }
    if (mode.kind === "create") {
      modalGeneration++;
      browseToken++;
      lastManagedSyncKey = "";
      lastManagedWorkspaceId = "";
      setError("");
      setBusy(false);
      setBrowsingDir(false);
      setNameDraft("");
      setCreatePaths([mode.initialPath ?? ""]);
      setPrimaryIdx(0);
      setNewDirInput("");
      queueMicrotask(() => firstPathInputRef?.focus());
    } else {
      const wsIdentity = `${mode.host.alias}::${mode.workspace.id}`;
      const syncKey = `${wsIdentity}::${mode.workspace.name}`;
      if (wsIdentity !== lastManagedWorkspaceId) {
        browseToken++;
        setBrowsingDir(false);
        lastManagedWorkspaceId = wsIdentity;
        setNewDirInput("");
      }
      if (syncKey !== lastManagedSyncKey) {
        modalGeneration++;
        lastManagedSyncKey = syncKey;
        setNameDraft(mode.workspace.name);
        setError("");
        setBusy(false);
      }
      if (mode.focusAddDir) {
        queueMicrotask(() => addDirInputRef?.focus());
      }
    }
  });

  const placeholderForHost = createMemo(() =>
    t.dialog.projectPathPlaceholder(props.mode?.host.kind),
  );

  const validCreatePaths = createMemo(() =>
    createPaths()
      .map((p) => p.trim())
      .filter(Boolean),
  );

  function updateCreatePath(index: number, value: string) {
    setCreatePaths((prev) => prev.map((item, i) => (i === index ? value : item)));
  }

  function appendCreatePathRow() {
    if (isLocked()) return;
    setCreatePaths((prev) => [...prev, ""]);
  }

  function removeCreatePathRow(index: number) {
    if (isLocked()) return;
    setCreatePaths((prev) => {
      if (prev.length <= 1) return prev;
      const next = prev.filter((_, i) => i !== index);
      createInputRefs.delete(next.length);
      createBrowseBtnRefs.delete(next.length);
      setPrimaryIdx((cur) => {
        if (cur === index) return 0;
        if (cur > index) return cur - 1;
        return Math.min(cur, next.length - 1);
      });
      return next;
    });
  }

  async function browseCreatePath(index: number) {
    const mode = props.mode;
    if (!mode || mode.kind !== "create" || !isLocalHost() || !nativeDialogAvailable || isLocked()) return;
    const gen = modalGeneration;
    const token = ++browseToken;
    setBrowsingDir(true);
    let didPick = false;
    try {
      const picked = await pickLocalDirectory({
        title: t.dialog.browseProjectTitle,
        defaultPath: createPaths()[index]?.trim() || undefined,
      });
      if (token !== browseToken || gen !== modalGeneration || props.mode?.kind !== "create") return;
      if (picked) {
        didPick = true;
        updateCreatePath(index, picked);
        setError("");
      }
    } finally {
      if (token === browseToken) {
        setBrowsingDir(false);
        queueMicrotask(() => {
          if (token !== browseToken || gen !== modalGeneration || props.mode?.kind !== "create") return;
          const inputEl = createInputRefs.get(index);
          const btnEl = createBrowseBtnRefs.get(index);
          const targetEl = didPick
            ? inputEl
            : btnEl?.isConnected && !btnEl.disabled
              ? btnEl
              : inputEl;
          if (targetEl?.isConnected && !targetEl.disabled) targetEl.focus();
        });
      }
    }
  }

  async function browseManageAddDir() {
    const mode = props.mode;
    if (!mode || mode.kind !== "manage" || !isLocalHost() || !nativeDialogAvailable || isLocked()) return;
    const gen = modalGeneration;
    const targetWsId = mode.workspace.id;
    const token = ++browseToken;
    setBrowsingDir(true);
    let didPick = false;
    try {
      const picked = await pickLocalDirectory({
        title: t.dialog.browseProjectTitle,
        defaultPath: newDirInput().trim() || mode.workspace.primaryPath || undefined,
      });
      if (
        token !== browseToken ||
        gen !== modalGeneration ||
        props.mode?.kind !== "manage" ||
        props.mode.workspace.id !== targetWsId
      ) {
        return;
      }
      if (picked) {
        didPick = true;
        setNewDirInput(picked);
        setError("");
      }
    } finally {
      if (token === browseToken) {
        setBrowsingDir(false);
        queueMicrotask(() => {
          if (
            token !== browseToken ||
            gen !== modalGeneration ||
            props.mode?.kind !== "manage" ||
            props.mode.workspace.id !== targetWsId
          ) {
            return;
          }
          const targetEl = didPick
            ? addDirInputRef
            : addDirBrowseBtnRef?.isConnected && !addDirBrowseBtnRef.disabled
              ? addDirBrowseBtnRef
              : addDirInputRef;
          if (targetEl?.isConnected && !targetEl.disabled) targetEl.focus();
        });
      }
    }
  }

  async function handleCreateSubmit(event: SubmitEvent) {
    event.preventDefault();
    const mode = props.mode;
    if (!mode || mode.kind !== "create" || isLocked()) return;

    const rawList = createPaths();
    const trimmedList = rawList.map((p) => p.trim()).filter(Boolean);
    if (trimmedList.length === 0) {
      setError("请至少输入一个目录路径。");
      return;
    }
    const chosenPrimary = rawList[primaryIdx()]?.trim() || trimmedList[0];

    setBusy(true);
    setError("");
    const gen = modalGeneration;
    try {
      const created = await createWorkspace({
        host: mode.host.alias,
        paths: trimmedList,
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

  async function handleAddDirSubmit(event: SubmitEvent) {
    event.preventDefault();
    const mode = props.mode;
    const path = newDirInput().trim();
    if (!mode || mode.kind !== "manage" || !path || isLocked()) return;
    setBusy(true);
    setError("");
    const gen = modalGeneration;
    try {
      const updated = await addWorkspaceDir(mode.host.alias, mode.workspace.id, path);
      if (gen === modalGeneration) setNewDirInput("");
      await props.onUpdated?.(mode.host.alias, updated);
      if (gen === modalGeneration) queueMicrotask(() => addDirInputRef?.focus());
    } catch (err) {
      if (gen === modalGeneration) setError(String(err));
    } finally {
      if (gen === modalGeneration) setBusy(false);
    }
  }

  async function handleSetPrimary(path: string) {
    const mode = props.mode;
    if (!mode || mode.kind !== "manage" || isLocked()) return;
    setBusy(true);
    setError("");
    const gen = modalGeneration;
    try {
      const updated = await setWorkspacePrimaryDir(mode.host.alias, mode.workspace.id, path);
      await props.onUpdated?.(mode.host.alias, updated);
    } catch (err) {
      if (gen === modalGeneration) setError(String(err));
    } finally {
      if (gen === modalGeneration) setBusy(false);
    }
  }

  async function handleRemoveDir(path: string) {
    const mode = props.mode;
    if (!mode || mode.kind !== "manage" || isLocked() || mode.workspace.paths.length <= 1) return;
    setBusy(true);
    setError("");
    const gen = modalGeneration;
    try {
      const updated = await removeWorkspaceDir(mode.host.alias, mode.workspace.id, path);
      await props.onUpdated?.(mode.host.alias, updated);
    } catch (err) {
      if (gen === modalGeneration) setError(String(err));
    } finally {
      if (gen === modalGeneration) setBusy(false);
    }
  }

  return (
    <Show when={props.mode}>
      {(mode) => (
        <dialog
          class="dialog ag-ws-dialog"
          ref={(element) => {
            dialogRef = element;
            queueMicrotask(() => {
              if (element.isConnected && !element.open) element.showModal();
            });
          }}
          aria-labelledby="ws-modal-title"
          onClose={() => props.onClose()}
          onCancel={(event) => {
            event.preventDefault();
            if (!isLocked()) props.onClose();
          }}
          onClick={(event) => {
            if (!isLocked() && dialogRef && isBackdropClick(event)) {
              props.onClose();
            }
          }}
        >
          <Show
            when={mode().kind === "create"}
            fallback={(() => {
              const manage = () => mode() as Extract<WorkspaceModalMode, { kind: "manage" }>;
              const ws = () => manage().workspace;
              const nameDirty = () =>
                nameDraft().trim() !== ws().name.trim() &&
                (nameDraft().trim().length > 0 || ws().name !== workspacePathBasename(ws().primaryPath));
              return (
                <div class="ag-ws-body">
                  <div class="dialog-top">
                    <div class="emblem">
                      <Layers size={22} />
                    </div>
                    <button
                      class="icon"
                      type="button"
                      title={t.dialog.close}
                      aria-label={t.dialog.close}
                      disabled={isLocked()}
                      onClick={() => { if (!isLocked()) props.onClose(); }}
                    >
                      <X size={18} />
                    </button>
                  </div>
                  <h2 id="ws-modal-title">管理工作区</h2>
                  <p class="ag-ws-desc">
                    目标主机：{manage().host.label}。多目录工作区会将全部目录一同传给语言服务，终端默认工作目录为主目录。
                  </p>

                  <form class="ag-ws-rename-row" onSubmit={(e) => void handleRenameSubmit(e)}>
                    <label for="ws-manage-name">工作区名称</label>
                    <div class="ag-ws-inline-row">
                      <input
                        id="ws-manage-name"
                        value={nameDraft()}
                        placeholder={workspacePathBasename(ws().primaryPath)}
                        disabled={isLocked()}
                        onInput={(e) => setNameDraft(e.currentTarget.value)}
                      />
                      <button
                        type="submit"
                        class="secondary"
                        disabled={isLocked() || !nameDirty()}
                      >
                        保存名称
                      </button>
                    </div>
                  </form>

                  <div class="ag-ws-dirs-section">
                    <div class="ag-ws-dirs-head">
                      <span>已关联目录 ({ws().paths.length})</span>
                      <span class="ag-ws-dirs-hint">★ 标记为主目录（终端默认 CWD）</span>
                    </div>
                    <div class="ag-ws-dirs-list">
                      <For each={ws().paths}>
                        {(dirPath, idx) => {
                          const isPrimary = () => idx() === 0 || dirPath === ws().primaryPath;
                          return (
                            <div class="ag-ws-dir-item" classList={{ "is-primary": isPrimary() }}>
                              <Folder size={14} class="ag-ws-dir-icon" />
                              <div class="ag-ws-dir-info">
                                <div class="ag-ws-dir-title">
                                  <span class="ag-ws-dir-base">{workspacePathBasename(dirPath)}</span>
                                  <Show when={isPrimary()}>
                                    <span class="ag-ws-primary-pill">
                                      <Star size={10} /> 主目录
                                    </span>
                                  </Show>
                                </div>
                                <div class="ag-ws-dir-path" title={dirPath}>{dirPath}</div>
                              </div>
                              <div class="ag-ws-dir-actions">
                                <Show when={!isPrimary()}>
                                  <button
                                    type="button"
                                    class="ag-ws-mini-btn"
                                    title="设为主目录"
                                    disabled={isLocked()}
                                    onClick={() => void handleSetPrimary(dirPath)}
                                  >
                                    <Star size={12} /> 设为主目录
                                  </button>
                                </Show>
                                <button
                                  type="button"
                                  class="ag-ws-mini-btn is-danger"
                                  title={
                                    ws().paths.length <= 1
                                      ? "工作区至少需要保留一个目录"
                                      : "从工作区移除此目录"
                                  }
                                  disabled={isLocked() || ws().paths.length <= 1}
                                  onClick={() => void handleRemoveDir(dirPath)}
                                >
                                  <Trash2 size={12} />
                                </button>
                              </div>
                            </div>
                          );
                        }}
                      </For>
                    </div>
                  </div>

                  <form class="ag-ws-add-dir-form" onSubmit={(e) => void handleAddDirSubmit(e)}>
                    <label for="ws-add-dir-input">添加目录到工作区</label>
                    <div class="ag-ws-inline-row">
                      <input
                        id="ws-add-dir-input"
                        ref={addDirInputRef}
                        placeholder={placeholderForHost()}
                        value={newDirInput()}
                        disabled={isLocked()}
                        onInput={(e) => setNewDirInput(e.currentTarget.value)}
                      />
                      <Show when={isLocalHost()}>
                        <button
                          ref={addDirBrowseBtnRef}
                          type="button"
                          class="secondary compact ag-ws-browse-btn"
                          title={nativeDialogAvailable ? undefined : commonText.browseDesktopOnly}
                          disabled={!nativeDialogAvailable || isLocked()}
                          onClick={() => void browseManageAddDir()}
                        >
                          <FolderOpen size={13} />
                          {commonText.browse}
                        </button>
                      </Show>
                      <button
                        type="submit"
                        class="primary"
                        disabled={isLocked() || !newDirInput().trim()}
                      >
                        <Plus size={13} /> 添加
                      </button>
                    </div>
                  </form>

                  <Show when={error()}>
                    <div class="notice error">{error()}</div>
                  </Show>

                  <div class="dialog-buttons ag-ws-footer">
                    <Show when={props.onRequestDelete}>
                      <button
                        type="button"
                        class="secondary ag-ws-delete-btn"
                        disabled={isLocked()}
                        onClick={() => {
                          if (isLocked()) return;
                          const current = manage();
                          props.onClose();
                          void props.onRequestDelete?.(current.host.alias, current.workspace);
                        }}
                      >
                        <Trash2 size={13} /> 删除工作区
                      </button>
                    </Show>
                    <button
                      type="button"
                      class="primary"
                      disabled={isLocked()}
                      onClick={() => { if (!isLocked()) props.onClose(); }}
                    >
                      完成
                    </button>
                  </div>
                </div>
              );
            })()}
          >
            {(() => {
              const create = () => mode() as Extract<WorkspaceModalMode, { kind: "create" }>;
              const multiCreate = () => createPaths().length > 1;
              const defaultPrimaryName = () => {
                const chosen = createPaths()[primaryIdx()]?.trim() || validCreatePaths()[0] || "";
                return chosen ? workspacePathBasename(chosen) : "默认使用主目录名";
              };
              return (
                <form class="ag-ws-body" onSubmit={(e) => void handleCreateSubmit(e)}>
                  <div class="dialog-top">
                    <div class="emblem">
                      <Show when={multiCreate()} fallback={<FolderPlus size={22} />}>
                        <Layers size={22} />
                      </Show>
                    </div>
                    <button
                      class="icon"
                      type="button"
                      title={t.dialog.close}
                      aria-label={t.dialog.close}
                      disabled={isLocked()}
                      onClick={() => { if (!isLocked()) props.onClose(); }}
                    >
                      <X size={18} />
                    </button>
                  </div>
                  <h2 id="ws-modal-title">
                    {multiCreate() ? "新建多目录工作区" : t.dialog.addProjectTitle}
                  </h2>
                  <p class="ag-ws-desc">
                    {t.dialog.addProjectDesc(create().host.label, create().host.kind)}
                    {" "}可添加多个目录组成多根目录工作区。
                  </p>

                  <div class="ag-ws-field">
                    <div class="ag-ws-dirs-head">
                      <label for="project-path">
                        {multiCreate() ? `工作区目录 (${createPaths().length})` : t.dialog.projectPathLabel}
                      </label>
                      <button
                        type="button"
                        class="ag-ws-add-more-btn"
                        disabled={isLocked()}
                        onClick={appendCreatePathRow}
                      >
                        <Plus size={12} /> 添加更多目录
                      </button>
                    </div>
                    <div class="ag-ws-create-paths">
                      <Index each={createPaths()}>
                        {(pathVal, idx) => (
                          <div class="ag-ws-create-row">
                            <Show when={multiCreate()}>
                              <button
                                type="button"
                                class="ag-ws-star-btn"
                                classList={{ "is-primary": primaryIdx() === idx }}
                                title={primaryIdx() === idx ? "当前为主目录" : "设为主目录"}
                                aria-label={primaryIdx() === idx ? "当前为主目录" : "设为主目录"}
                                disabled={isLocked()}
                                onClick={() => setPrimaryIdx(idx)}
                              >
                                <Star size={13} />
                              </button>
                            </Show>
                            <input
                              id={idx === 0 ? "project-path" : undefined}
                              ref={(el) => {
                                createInputRefs.set(idx, el);
                                if (idx === 0) firstPathInputRef = el;
                              }}
                              autofocus={idx === 0}
                              placeholder={placeholderForHost()}
                              value={pathVal()}
                              disabled={isLocked()}
                              onInput={(e) => updateCreatePath(idx, e.currentTarget.value)}
                            />
                            <Show when={isLocalHost()}>
                              <button
                                ref={(el) => {
                                  createBrowseBtnRefs.set(idx, el);
                                }}
                                type="button"
                                class="secondary compact ag-ws-browse-btn"
                                title={nativeDialogAvailable ? undefined : commonText.browseDesktopOnly}
                                disabled={!nativeDialogAvailable || isLocked()}
                                onClick={() => void browseCreatePath(idx)}
                              >
                                <FolderOpen size={13} />
                                {commonText.browse}
                              </button>
                            </Show>
                            <Show when={multiCreate()}>
                              <button
                                type="button"
                                class="ag-ws-remove-row-btn"
                                title="移除此行"
                                aria-label="移除此行"
                                disabled={isLocked()}
                                onClick={() => removeCreatePathRow(idx)}
                              >
                                <X size={13} />
                              </button>
                            </Show>
                          </div>
                        )}
                      </Index>
                    </div>
                  </div>

                  <Show when={multiCreate() || nameDraft().length > 0}>
                    <div class="ag-ws-field">
                      <label for="ws-create-name">工作区名称（可选）</label>
                      <input
                        id="ws-create-name"
                        placeholder={defaultPrimaryName()}
                        value={nameDraft()}
                        disabled={isLocked()}
                        onInput={(e) => setNameDraft(e.currentTarget.value)}
                      />
                    </div>
                  </Show>

                  <Show when={error()}>
                    <div class="notice error">{error()}</div>
                  </Show>

                  <div class="dialog-buttons">
                    <button
                      type="button"
                      class="secondary"
                      disabled={isLocked()}
                      onClick={() => { if (!isLocked()) props.onClose(); }}
                    >
                      {t.dialog.cancel}
                    </button>
                    <button
                      type="submit"
                      class="primary"
                      disabled={isLocked() || validCreatePaths().length === 0}
                    >
                      {multiCreate() ? "创建工作区" : t.dialog.addFolder}
                    </button>
                  </div>
                </form>
              );
            })()}
          </Show>
        </dialog>
      )}
    </Show>
  );
}
