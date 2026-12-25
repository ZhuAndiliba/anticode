import {
  Archive,
  ArchiveRestore,
  Check,
  CheckSquare,
  ChevronDown,
  ChevronRight,
  Code2,
  Copy,
  EyeOff,
  FileText,
  Folder,
  FolderInput,
  FolderOpen,
  FolderPlus,
  GitFork,
  History,
  Layers,
  MoreHorizontal,
  Pencil,
  Pin,
  PinOff,
  Plus,
  Search,
  Square,
  Star,
  Trash2,
  X,
} from "lucide-solid";
import { createEffect, createMemo, createSignal, For, Show, type JSX } from "solid-js";
import type { ConversationSummary } from "../types";
import {
  ContextMenu,
  type ContextMenuAnchor,
  type ContextMenuEntry,
} from "./ContextMenu";
import { ICON_SIZE } from "./ui";
import "./ProjectSidebarTree.css";
import { commonText, compactRelativeTime, projectSidebarTreeText as zh } from "../locales/zh-CN";
import { copyText } from "../lib/clipboard";
import {
  clearOrderedSelection,
  EMPTY_ORDERED_SELECTION,
  isToggleModifier,
  navigateOrderedSelection,
  pruneOrderedSelection,
  resolveOrderedContextMenu,
  selectAllOrderedItems,
  selectOrderedItems,
  type OrderedNavigationDirection,
  type OrderedSelection,
} from "../lib/fileTreeSelection";
import { pathBasename } from "../lib/paths";
import { resolveSidebarSwarmPill } from "../lib/sidebarSwarmPill";
import { formatRelativeTime } from "../lib/time";

export type ConversationStatusBadge =
  | "idle"
  | "running"
  | "background"
  | "standby"
  | "awaitingApproval"
  | "unread"
  | "error";

export type SidebarProjectItem = {
  id?: string;
  path: string;
  paths?: readonly string[];
  alias?: string;
  pinned?: boolean;
  conversations: readonly ConversationSummary[];
};

export type ProjectSidebarTreeProps = {
  hostAlias: string;
  hostOnline: boolean;
  projects: readonly SidebarProjectItem[];
  unmappedConversations?: readonly ConversationSummary[];
  archivedConversations?: readonly ConversationSummary[];
  selectedProjectPath?: string | null;
  selectedWorkspaceId?: string | null;
  selectedCascadeId?: string | null;
  collapsedProjects?: ReadonlySet<string> | readonly string[];
  conversationStatuses?: Readonly<Record<string, ConversationStatusBadge>>;
  conversationStatusTooltips?: Readonly<Record<string, string>>;
  unreadCascadeIds?: ReadonlySet<string> | readonly string[];
  awaitingApprovalCascadeIds?: ReadonlySet<string> | readonly string[];
  overflowLimit?: number;
  multiSelectMode?: boolean;
  onMultiSelectModeChange?: (enabled: boolean) => void;

  // Project / Workspace actions
  onToggleProjectCollapse?: (projectPath: string, workspaceId?: string) => void;
  onSelectProject?: (projectPath: string, workspaceId?: string) => void;
  onNewChatInProject?: (projectPath: string, workspaceId?: string) => void;
  onNewUnmappedChat?: () => void;
  onTogglePinProject?: (projectPath: string, nextPinned: boolean, workspaceId?: string) => void;
  onRenameProjectAlias?: (projectPath: string, nextAlias: string, workspaceId?: string) => void | Promise<void>;
  onManageWorkspace?: (project: SidebarProjectItem, focusAddDir?: boolean) => void;
  onSetWorkspacePrimaryDir?: (workspaceId: string, path: string) => void | Promise<void>;
  onCopyProjectPath?: (projectPath: string) => void | Promise<void>;
  onRevealProjectInExplorer?: (projectPath: string) => void | Promise<void>;
  onOpenProjectInExternalEditor?: (projectPath: string) => void | Promise<void>;
  onArchiveAllInProject?: (projectPath: string, cascadeIds: string[]) => void | Promise<void>;
  onHideProject?: (projectPath: string, workspaceId?: string) => void | Promise<void>;

  // Conversation actions
  onSelectConversation?: (projectPath: string, conv: ConversationSummary, workspaceId?: string) => void;
  onTogglePinConversation?: (
    conv: ConversationSummary,
    nextPinned: boolean,
  ) => void | Promise<void>;
  onRenameConversation?: (
    conv: ConversationSummary,
    nextTitle: string,
  ) => void | Promise<void>;
  onArchiveConversation?: (
    conv: ConversationSummary,
    nextArchived: boolean,
  ) => void | Promise<void>;
  onForkConversation?: (conv: ConversationSummary) => void | Promise<void>;
  onMoveConversationToProject?: (
    conv: ConversationSummary,
    targetProjectPath: string,
    targetWorkspaceId?: string,
  ) => void | Promise<void>;
  onCopySessionId?: (conv: ConversationSummary) => void | Promise<void>;
  onCopyFullMarkdown?: (conv: ConversationSummary) => void | Promise<void>;
  onDeleteConversation?: (conv: ConversationSummary) => void | Promise<void>;

  // Batch actions
  onBatchArchiveConversations?: (cascadeIds: string[]) => void | Promise<void>;
  onBatchDeleteConversations?: (cascadeIds: string[]) => void | Promise<void>;

  // Archived drawer batch actions
  onUnarchiveAll?: (cascadeIds: string[]) => void | Promise<void>;
  onClearArchived?: (cascadeIds: string[]) => void | Promise<void>;
};

type MenuTarget =
  | { kind: "project"; project: SidebarProjectItem }
  | { kind: "conversation"; projectPath: string; workspaceId?: string; conv: ConversationSummary }
  | { kind: "conversation-batch"; cascadeIds: string[] }
  | { kind: "archived"; conv: ConversationSummary };

function workspaceItemKey(project: SidebarProjectItem): string {
  return project.id || project.path;
}

function workspaceAttachedPaths(project: SidebarProjectItem): readonly string[] {
  return project.paths && project.paths.length > 0 ? project.paths : [project.path];
}

function buildWorkspaceTooltip(project: SidebarProjectItem, label: string): string {
  const paths = workspaceAttachedPaths(project);
  if (paths.length <= 1) {
    return label && label !== pathBasename(project.path) ? `${label} (${project.path})` : project.path;
  }
  const lines = [`${label}（${paths.length} 个目录）`];
  paths.forEach((p, idx) => {
    lines.push(idx === 0 ? `★ ${p}（主目录）` : `• ${p}`);
  });
  return lines.join("\n");
}

const DEFAULT_OVERFLOW_LIMIT = 6;
const UNTITLED_LABEL = commonText.untitledConversation;

function normalizePathKey(rawPath: string): string {
  return rawPath.replace(/[\\/]+$/, "");
}

function setHas(
  collection: ReadonlySet<string> | readonly string[] | undefined,
  value: string,
): boolean {
  if (!collection) return false;
  if (collection instanceof Set) return collection.has(value);
  return (collection as readonly string[]).includes(value);
}

export function ProjectSidebarTree(props: ProjectSidebarTreeProps): JSX.Element {
  let treeRootRef: HTMLDivElement | undefined;
  let lastHostAlias = props.hostAlias;
  let lastControlledMultiSelect = props.multiSelectMode;

  const [localCollapsed, setLocalCollapsed] = createSignal<Set<string>>(new Set());
  const [expandedOverflow, setExpandedOverflow] = createSignal<Set<string>>(new Set());
  const [unmappedCollapsed, setUnmappedCollapsed] = createSignal(false);
  const [archivedOpen, setArchivedOpen] = createSignal(false);
  const [archivedFilter, setArchivedFilter] = createSignal("");

  // Multi-select & keyboard cursor state
  const [internalMultiSelect, setInternalMultiSelect] = createSignal(false);
  const [selection, setSelection] = createSignal<OrderedSelection>(EMPTY_ORDERED_SELECTION);

  // Inline editing state
  const [editingConvId, setEditingConvId] = createSignal<string | null>(null);
  const [editingConvDraft, setEditingConvDraft] = createSignal("");
  const [editingProjectPath, setEditingProjectPath] = createSignal<string | null>(null);
  const [editingProjectDraft, setEditingProjectDraft] = createSignal("");

  // Context menu state
  const [menuOpen, setMenuOpen] = createSignal(false);
  const [menuAnchor, setMenuAnchor] = createSignal<ContextMenuAnchor | null>(null);
  const [menuTarget, setMenuTarget] = createSignal<MenuTarget | null>(null);

  const overflowLimit = createMemo(() =>
    Math.max(1, props.overflowLimit ?? DEFAULT_OVERFLOW_LIMIT),
  );

  const multiSelectActive = createMemo(() =>
    props.multiSelectMode !== undefined ? props.multiSelectMode : internalMultiSelect(),
  );

  const selectedIdSet = createMemo(() => new Set(selection().selectedIds));

  function setMultiSelect(next: boolean): void {
    if (props.multiSelectMode === undefined) {
      setInternalMultiSelect(next);
    }
    props.onMultiSelectModeChange?.(next);
    if (!next) {
      setSelection((prev) => clearOrderedSelection(prev));
    }
  }

  function isProjectCollapsed(project: SidebarProjectItem): boolean {
    const key = workspaceItemKey(project);
    if (props.collapsedProjects !== undefined) {
      return setHas(props.collapsedProjects, key) || setHas(props.collapsedProjects, project.path);
    }
    return localCollapsed().has(key);
  }

  function toggleProjectCollapse(project: SidebarProjectItem): void {
    const key = workspaceItemKey(project);
    if (props.onToggleProjectCollapse) {
      props.onToggleProjectCollapse(project.path, project.id);
      return;
    }
    setLocalCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }

  function isOverflowExpanded(key: string): boolean {
    return expandedOverflow().has(key);
  }

  function toggleOverflowExpanded(key: string): void {
    setExpandedOverflow((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }

  const orderedProjects = createMemo(() => {
    const pinned: SidebarProjectItem[] = [];
    const regular: SidebarProjectItem[] = [];
    for (const item of props.projects) {
      if (item.pinned) pinned.push(item);
      else regular.push(item);
    }
    return [...pinned, ...regular];
  });

  function sortConversations(list: readonly ConversationSummary[]): ConversationSummary[] {
    const pinned: ConversationSummary[] = [];
    const regular: ConversationSummary[] = [];
    for (const conv of list) {
      if (conv.archived) continue;
      if (conv.pinned) pinned.push(conv);
      else regular.push(conv);
    }
    return [...pinned, ...regular];
  }

  const unmappedActive = createMemo(() =>
    sortConversations(props.unmappedConversations ?? []),
  );

  const archivedList = createMemo(() => props.archivedConversations ?? []);

  const filteredArchived = createMemo(() => {
    const q = archivedFilter().trim().toLowerCase();
    const list = archivedList();
    if (!q) return list;
    return list.filter((conv) => {
      const title = (conv.title || UNTITLED_LABEL).toLowerCase();
      const id = conv.cascadeId.toLowerCase();
      const pathHit = conv.workspacePaths.some((p) => p.toLowerCase().includes(q));
      return title.includes(q) || id.includes(q) || pathHit;
    });
  });

  const activeConversationMap = createMemo(() => {
    const map = new Map<string, ConversationSummary>();
    for (const proj of orderedProjects()) {
      for (const conv of sortConversations(proj.conversations)) {
        map.set(conv.cascadeId, conv);
      }
    }
    for (const conv of unmappedActive()) {
      map.set(conv.cascadeId, conv);
    }
    return map;
  });

  const allSelectableIds = createMemo(() => {
    const ids: string[] = [];
    for (const proj of orderedProjects()) {
      for (const conv of sortConversations(proj.conversations)) {
        ids.push(conv.cascadeId);
      }
    }
    for (const conv of unmappedActive()) {
      ids.push(conv.cascadeId);
    }
    return ids;
  });

  const visibleConversationIds = createMemo(() => {
    const ids: string[] = [];
    const limit = overflowLimit();
    for (const proj of orderedProjects()) {
      if (isProjectCollapsed(proj)) continue;
      const list = sortConversations(proj.conversations);
      const shown =
        isOverflowExpanded(workspaceItemKey(proj)) || list.length <= limit
          ? list
          : list.slice(0, limit);
      for (const conv of shown) {
        ids.push(conv.cascadeId);
      }
    }
    if (!unmappedCollapsed()) {
      const list = unmappedActive();
      const shown =
        isOverflowExpanded("__unmapped__") || list.length <= limit
          ? list
          : list.slice(0, limit);
      for (const conv of shown) {
        ids.push(conv.cascadeId);
      }
    }
    return ids;
  });

  createEffect(() => {
    const host = props.hostAlias;
    if (host !== lastHostAlias) {
      lastHostAlias = host;
      setSelection(EMPTY_ORDERED_SELECTION);
      if (props.multiSelectMode === undefined) {
        setInternalMultiSelect(false);
      }
    }
  });

  createEffect(() => {
    const mode = props.multiSelectMode;
    if (lastControlledMultiSelect === true && mode === false) {
      setSelection((prev) => clearOrderedSelection(prev));
    }
    lastControlledMultiSelect = mode;
  });

  createEffect(() => {
    const validIds = allSelectableIds();
    setSelection((prev) => pruneOrderedSelection(prev, validIds));
  });

  const selectedCount = createMemo(() => {
    const activeSet = new Set(allSelectableIds());
    let count = 0;
    for (const id of selection().selectedIds) {
      if (activeSet.has(id)) count += 1;
    }
    return count;
  });

  const showBatchBar = createMemo(() => multiSelectActive() || selectedCount() > 1);

  function getSelectedValidIds(): string[] {
    const activeSet = new Set(allSelectableIds());
    const result: string[] = [];
    for (const id of selection().selectedIds) {
      if (activeSet.has(id)) result.push(id);
    }
    return result;
  }

  function focusConversationRow(cascadeId: string | null): void {
    if (!cascadeId || !treeRootRef) return;
    const rows = treeRootRef.querySelectorAll<HTMLElement>(".ag-tree-conv-row[data-conv-id]");
    for (const row of rows) {
      if (row.dataset.convId === cascadeId) {
        row.focus();
        row.scrollIntoView({ block: "nearest" });
        return;
      }
    }
  }

  function toggleSelectId(cascadeId: string, range = false): void {
    setSelection((prev) =>
      selectOrderedItems(prev, visibleConversationIds(), cascadeId, {
        range,
        toggle: !range,
        defaultAnchorId: props.selectedCascadeId ?? null,
      }),
    );
  }

  function toggleSelectAll(): void {
    const all = allSelectableIds();
    if (all.length === 0) return;
    if (selectedCount() >= all.length) {
      setSelection((prev) => clearOrderedSelection(prev));
    } else {
      setSelection((prev) => selectAllOrderedItems(prev, all));
    }
  }

  function enterMultiSelectWith(cascadeId?: string): void {
    setMultiSelect(true);
    if (cascadeId) {
      setSelection((prev) => {
        if (prev.selectedIds.includes(cascadeId)) {
          return { ...prev, focusedId: cascadeId, anchorId: cascadeId };
        }
        return selectOrderedItems(prev, visibleConversationIds(), cascadeId, { toggle: true });
      });
    }
  }

  function runBatchArchive(cascadeIds: string[]): void {
    if (cascadeIds.length === 0) return;
    if (props.onBatchArchiveConversations) {
      void props.onBatchArchiveConversations(cascadeIds);
    } else if (props.onArchiveConversation) {
      const map = activeConversationMap();
      for (const id of cascadeIds) {
        const conv = map.get(id);
        if (conv) void props.onArchiveConversation(conv, true);
      }
    }
    setMultiSelect(false);
  }

  function runBatchDelete(cascadeIds: string[]): void {
    if (cascadeIds.length === 0) return;
    if (props.onBatchDeleteConversations) {
      void props.onBatchDeleteConversations(cascadeIds);
    } else if (props.onDeleteConversation) {
      const map = activeConversationMap();
      for (const id of cascadeIds) {
        const conv = map.get(id);
        if (conv) void props.onDeleteConversation(conv);
      }
    }
    setMultiSelect(false);
  }

  function resolveConversationMenuTarget(
    projectPath: string,
    conv: ConversationSummary,
    workspaceId?: string,
  ): MenuTarget {
    const scopeIds = multiSelectActive() ? allSelectableIds() : visibleConversationIds();
    const res = resolveOrderedContextMenu(selection(), scopeIds, conv.cascadeId);
    setSelection(res.selection);
    if (res.isBatch) {
      return { kind: "conversation-batch", cascadeIds: res.targetIds };
    }
    return { kind: "conversation", projectPath, workspaceId, conv };
  }

  function resolveConversationStatus(conv: ConversationSummary): ConversationStatusBadge {
    const explicit = props.conversationStatuses?.[conv.cascadeId];
    if (explicit) return explicit;
    if (setHas(props.awaitingApprovalCascadeIds, conv.cascadeId)) {
      return "awaitingApproval";
    }
    const statusLower = (conv.status ?? "").toLowerCase();
    if (
      props.hostOnline &&
      (statusLower.includes("approval") || statusLower.includes("waiting"))
    ) {
      return "awaitingApproval";
    }
    if (props.hostOnline && statusLower.includes("running")) {
      return "running";
    }
    if (props.hostOnline && statusLower === "background") {
      return "background";
    }
    if (props.hostOnline && statusLower === "standby") {
      return "standby";
    }
    if (setHas(props.unreadCascadeIds, conv.cascadeId)) {
      return "unread";
    }
    if (statusLower.includes("error") || statusLower.includes("failed")) {
      return "error";
    }
    return "idle";
  }

  function openMenuAt(anchor: ContextMenuAnchor, target: MenuTarget): void {
    setMenuTarget(target);
    setMenuAnchor(anchor);
    setMenuOpen(true);
  }

  function openMenuFromMouse(event: MouseEvent, target: MenuTarget): void {
    event.preventDefault();
    event.stopPropagation();
    openMenuAt({ x: event.clientX, y: event.clientY }, target);
  }

  function openMenuFromButton(event: MouseEvent, target: MenuTarget): void {
    event.preventDefault();
    event.stopPropagation();
    const rect = (event.currentTarget as HTMLElement).getBoundingClientRect();
    openMenuAt({ x: Math.round(rect.right), y: Math.round(rect.bottom + 4), trigger: event.currentTarget as HTMLElement }, target);
  }

  function startProjectAliasRename(project: SidebarProjectItem): void {
    setEditingConvId(null);
    setEditingProjectPath(workspaceItemKey(project));
    setEditingProjectDraft(project.alias?.trim() || pathBasename(project.path));
  }

  function cancelProjectAliasRename(): void {
    setEditingProjectPath(null);
    setEditingProjectDraft("");
  }

  function commitProjectAliasRename(project: SidebarProjectItem): void {
    const key = workspaceItemKey(project);
    if (editingProjectPath() !== key) return;
    const raw = editingProjectDraft().trim();
    const base = pathBasename(project.path);
    const nextAlias = raw === base ? "" : raw;
    cancelProjectAliasRename();
    if (nextAlias !== (project.alias?.trim() ?? "")) {
      void props.onRenameProjectAlias?.(project.path, nextAlias, project.id);
    }
  }

  function startConversationRename(conv: ConversationSummary): void {
    setEditingProjectPath(null);
    setEditingConvId(conv.cascadeId);
    setEditingConvDraft(conv.title || "");
  }

  function cancelConversationRename(): void {
    setEditingConvId(null);
    setEditingConvDraft("");
  }

  function commitConversationRename(conv: ConversationSummary): void {
    if (editingConvId() !== conv.cascadeId) return;
    const nextTitle = editingConvDraft().trim();
    cancelConversationRename();
    if (nextTitle && nextTitle !== conv.title) {
      void props.onRenameConversation?.(conv, nextTitle);
    }
  }

  const contextMenuItems = createMemo<ContextMenuEntry[]>(() => {
    const target = menuTarget();
    if (!target) return [];

    if (target.kind === "project") {
      const project = target.project;
      const activeConvs = sortConversations(project.conversations);
      const isPinned = Boolean(project.pinned);
      const attached = workspaceAttachedPaths(project);
      const isMulti = attached.length > 1;
      const primaryDirEntries: ContextMenuEntry[] = isMulti && project.id
        ? attached.map((dirPath, idx) => ({
            id: `ws-primary-${idx}-${dirPath}`,
            label: idx === 0 ? `${pathBasename(dirPath)}（主目录）` : pathBasename(dirPath),
            icon: idx === 0 ? <Star size={13} /> : <Folder size={13} />,
            checked: idx === 0,
            disabled: idx === 0,
            onSelect: () => void props.onSetWorkspacePrimaryDir?.(project.id!, dirPath),
          }))
        : [];

      const entries: ContextMenuEntry[] = [
        {
          id: "project-new-chat",
          label: commonText.newChat,
          icon: <Plus size={13} />,
          disabled: !props.hostOnline,
          onSelect: () => props.onNewChatInProject?.(project.path, project.id),
        },
        {
          id: "project-pin",
          label: isPinned ? zh.contextMenuItems : zh.contextMenuItems2,
          icon: isPinned ? <PinOff size={13} /> : <Pin size={13} />,
          onSelect: () => props.onTogglePinProject?.(project.path, !isPinned, project.id),
        },
        {
          id: "project-rename-alias",
          label: isMulti ? "重命名工作区" : zh.contextMenuItemsLabel2,
          icon: <Pencil size={13} />,
          onSelect: () => startProjectAliasRename(project),
        },
      ];

      if (props.onManageWorkspace) {
        entries.push(
          { type: "divider", id: "div-ws-manage" },
          {
            id: "ws-add-folder",
            label: "添加目录到工作区...",
            icon: <FolderPlus size={13} />,
            onSelect: () => props.onManageWorkspace?.(project, true),
          },
          {
            id: "ws-manage-folders",
            label: isMulti ? `管理工作区目录 (${attached.length})...` : "管理工作区目录...",
            icon: <Layers size={13} />,
            onSelect: () => props.onManageWorkspace?.(project, false),
          },
        );
        if (primaryDirEntries.length > 0 && props.onSetWorkspacePrimaryDir) {
          entries.push({
            id: "ws-switch-primary",
            label: "切换主目录",
            icon: <Star size={13} />,
            children: primaryDirEntries,
          });
        }
      }

      entries.push(
        { type: "divider", id: "div-project-1" },
        {
          id: "project-copy-path",
          label: isMulti ? "复制主目录路径" : commonText.copyPath,
          icon: <Copy size={13} />,
          onSelect: () => {
            if (props.onCopyProjectPath) {
              void props.onCopyProjectPath(project.path);
            } else {
              void copyText(project.path);
            }
          },
        },
        {
          id: "project-reveal",
          label: zh.contextMenuItemsLabel4,
          icon: <FolderOpen size={13} />,
          onSelect: () => void props.onRevealProjectInExplorer?.(project.path),
        },
        {
          id: "project-external-editor",
          label: commonText.openInExternalEditor,
          icon: <Code2 size={13} />,
          onSelect: () => void props.onOpenProjectInExternalEditor?.(project.path),
        },
        { type: "divider", id: "div-project-2" },
        {
          id: "project-archive-all",
          label: zh.contextMenuItemsLabel6(activeConvs.length),
          icon: <Archive size={13} />,
          disabled: activeConvs.length === 0,
          onSelect: () =>
            void props.onArchiveAllInProject?.(
              project.path,
              activeConvs.map((c) => c.cascadeId),
            ),
        },
        {
          id: "project-batch-mode",
          label: zh.contextMenuItemsLabel7,
          icon: <CheckSquare size={13} />,
          disabled: activeConvs.length === 0,
          onSelect: () => enterMultiSelectWith(),
        },
        {
          id: "project-hide",
          label: isMulti ? "删除工作区" : zh.contextMenuItemsLabel8,
          icon: isMulti ? <Trash2 size={13} /> : <EyeOff size={13} />,
          tone: "danger",
          onSelect: () => void props.onHideProject?.(project.path, project.id),
        },
      );

      return entries;
    }

    if (target.kind === "archived") {
      const conv = target.conv;
      return [
        {
          id: "arch-unarchive",
          label: zh.contextMenuItemsLabel9,
          icon: <ArchiveRestore size={13} />,
          onSelect: () => void props.onArchiveConversation?.(conv, false),
        },
        { type: "divider", id: "div-arch-1" },
        {
          id: "arch-copy-id",
          label: commonText.copySessionId,
          icon: <Copy size={13} />,
          onSelect: () => {
            if (props.onCopySessionId) {
              void props.onCopySessionId(conv);
            } else {
              void copyText(conv.cascadeId);
            }
          },
        },
        {
          id: "arch-copy-md",
          label: zh.contextMenuItemsLabel11,
          icon: <FileText size={13} />,
          onSelect: () => void props.onCopyFullMarkdown?.(conv),
        },
        { type: "divider", id: "div-arch-2" },
        {
          id: "arch-delete",
          label: zh.contextMenuItemsLabel12,
          icon: <Trash2 size={13} />,
          tone: "danger",
          onSelect: () => void props.onDeleteConversation?.(conv),
        },
      ];
    }

    if (target.kind === "conversation-batch") {
      const ids = target.cascadeIds;
      const count = ids.length;
      return [
        {
          id: "conv-batch-archive",
          label: `${zh.span3}（${count} 项）`,
          icon: <Archive size={ICON_SIZE.sm} />,
          onSelect: () => runBatchArchive(ids),
        },
        {
          id: "conv-batch-delete",
          label: `${zh.span4}（${count} 项）`,
          icon: <Trash2 size={ICON_SIZE.sm} />,
          tone: "danger",
          onSelect: () => runBatchDelete(ids),
        },
        { type: "divider", id: "div-conv-batch-1" },
        {
          id: "conv-batch-clear",
          label: multiSelectActive() ? zh.contextMenuItems6 : "取消多选",
          icon: <X size={ICON_SIZE.sm} />,
          onSelect: () => setMultiSelect(false),
        },
      ];
    }

    const { conv, projectPath, workspaceId } = target;
    const currentKey = normalizePathKey(projectPath);
    const moveTargets: ContextMenuEntry[] = orderedProjects().map((proj) => {
      const isCurrent = workspaceId
        ? proj.id === workspaceId
        : normalizePathKey(proj.path) === currentKey;
      const attached = workspaceAttachedPaths(proj);
      const baseLabel = proj.alias?.trim() || pathBasename(proj.path);
      const displayName = attached.length > 1 ? `${baseLabel} (${attached.length})` : baseLabel;
      return {
        id: `move-to-${workspaceItemKey(proj)}`,
        label: displayName,
        icon: attached.length > 1 ? <Layers size={13} /> : <Folder size={13} />,
        checked: isCurrent,
        disabled: isCurrent,
        onSelect: () => void props.onMoveConversationToProject?.(conv, proj.path, proj.id),
      };
    });

    return [
      {
        id: "conv-pin",
        label: conv.pinned ? zh.contextMenuItems3 : zh.contextMenuItems4,
        icon: conv.pinned ? <PinOff size={13} /> : <Pin size={13} />,
        onSelect: () => void props.onTogglePinConversation?.(conv, !conv.pinned),
      },
      {
        id: "conv-rename",
        label: commonText.rename,
        icon: <Pencil size={13} />,
        disabled: !props.hostOnline,
        onSelect: () => startConversationRename(conv),
      },
      {
        id: "conv-archive",
        label: conv.archived ? zh.contextMenuItemsLabel9 : zh.contextMenuItems5,
        icon: conv.archived ? <ArchiveRestore size={13} /> : <Archive size={13} />,
        onSelect: () => void props.onArchiveConversation?.(conv, !conv.archived),
      },
      { type: "divider", id: "div-conv-1" },
      {
        id: "conv-fork",
        label: zh.contextMenuItemsLabel14,
        icon: <GitFork size={13} />,
        disabled: !props.hostOnline,
        onSelect: () => void props.onForkConversation?.(conv),
      },
      {
        id: "conv-move",
        label: zh.contextMenuItemsLabel15,
        icon: <FolderInput size={13} />,
        disabled: moveTargets.length === 0,
        children: moveTargets,
      },
      { type: "divider", id: "div-conv-2" },
      {
        id: "conv-copy-id",
        label: commonText.copySessionId,
        icon: <Copy size={13} />,
        onSelect: () => {
          if (props.onCopySessionId) {
            void props.onCopySessionId(conv);
          } else {
            void copyText(conv.cascadeId);
          }
        },
      },
      {
        id: "conv-copy-md",
        label: zh.contextMenuItemsLabel11,
        icon: <FileText size={13} />,
        onSelect: () => void props.onCopyFullMarkdown?.(conv),
      },
      {
        id: "conv-multi-select",
        label: multiSelectActive() ? zh.contextMenuItems6 : zh.contextMenuItems7,
        icon: <CheckSquare size={13} />,
        onSelect: () => {
          if (multiSelectActive()) {
            setMultiSelect(false);
          } else {
            enterMultiSelectWith(conv.cascadeId);
          }
        },
      },
      { type: "divider", id: "div-conv-3" },
      {
        id: "conv-delete",
        label: zh.contextMenuItemsLabel12,
        icon: <Trash2 size={13} />,
        tone: "danger",
        onSelect: () => void props.onDeleteConversation?.(conv),
      },
    ];
  });

  function renderConversationRow(projectPath: string, conv: ConversationSummary, workspaceId?: string): JSX.Element {
    const isActive = () => props.selectedCascadeId === conv.cascadeId;
    const isEditing = () => editingConvId() === conv.cascadeId;
    const isChecked = () => selectedIdSet().has(conv.cascadeId);
    const badge = () => resolveConversationStatus(conv);
    const displayTitle = () => conv.title || UNTITLED_LABEL;
    const timeText = () => formatRelativeTime(conv.updatedAt ?? conv.createdAt, compactRelativeTime, 30);

    function openConversation(): void {
      if (!multiSelectActive()) {
        setSelection({
          selectedIds: [],
          focusedId: conv.cascadeId,
          anchorId: conv.cascadeId,
        });
      }
      props.onSelectConversation?.(projectPath, conv, workspaceId);
    }

    function handleRowClick(event: MouseEvent): void {
      if (isEditing()) return;
      const range = event.shiftKey;
      const toggle = isToggleModifier(event);
      if (range || toggle) {
        (event.currentTarget as HTMLElement).focus({ preventScroll: true });
        setSelection((prev) =>
          selectOrderedItems(prev, visibleConversationIds(), conv.cascadeId, {
            range,
            toggle,
            defaultAnchorId: props.selectedCascadeId ?? null,
          }),
        );
        return;
      }
      if (multiSelectActive()) {
        toggleSelectId(conv.cascadeId, false);
        return;
      }
      openConversation();
    }

    function handleRowKeyDown(e: KeyboardEvent): void {
      if (isEditing() || e.target !== e.currentTarget) return;

      let navDir: OrderedNavigationDirection | null = null;
      if (e.key === "ArrowDown") navDir = "down";
      else if (e.key === "ArrowUp") navDir = "up";
      else if (e.key === "Home") navDir = "first";
      else if (e.key === "End") navDir = "last";

      if (navDir) {
        e.preventDefault();
        const next = navigateOrderedSelection(selection(), visibleConversationIds(), navDir, {
          extend: e.shiftKey,
          fallbackFocusId: conv.cascadeId,
          preserveSelection: multiSelectActive(),
        });
        setSelection(next);
        focusConversationRow(next.focusedId);
        return;
      }

      if (e.key === "Enter") {
        e.preventDefault();
        openConversation();
        return;
      }

      if (e.key === " ") {
        e.preventDefault();
        if (multiSelectActive() || isToggleModifier(e) || selectedCount() > 0) {
          toggleSelectId(conv.cascadeId, e.shiftKey);
        } else {
          openConversation();
        }
        return;
      }

      if (e.key === "Escape") {
        if (!menuOpen() && (selectedCount() > 0 || multiSelectActive())) {
          e.preventDefault();
          e.stopPropagation();
          setMultiSelect(false);
        }
        return;
      }

      if ((e.key === "a" || e.key === "A") && isToggleModifier(e)) {
        e.preventDefault();
        setSelection((prev) => selectAllOrderedItems(prev, visibleConversationIds()));
        return;
      }

      if (e.key === "ContextMenu" || (e.shiftKey && e.key === "F10")) {
        e.preventDefault();
        e.stopPropagation();
        const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
        openMenuAt(
          { x: Math.round(rect.left + 24), y: Math.round(rect.bottom + 2), trigger: e.currentTarget as HTMLElement },
          resolveConversationMenuTarget(projectPath, conv, workspaceId),
        );
      }
    }

    return (
      <div
        class="ag-tree-conv-row"
        data-conv-id={conv.cascadeId}
        classList={{
          "is-active": isActive(),
          "is-offline": !props.hostOnline,
          "is-checked": isChecked(),
          "is-editing": isEditing(),
          "is-unread": badge() === "unread",
          "is-approval": badge() === "awaitingApproval",
        }}
        title={
          props.hostOnline
            ? zh.agTreeConvRow(displayTitle())
            : zh.agTreeConvRow2(displayTitle())
        }
        draggable={!isEditing()}
        onDragStart={(e) => {
          if (isEditing() || !e.dataTransfer) return;
          const payload = JSON.stringify({
            cascadeId: conv.cascadeId,
            title: displayTitle(),
            projectName: projectPath ? pathBasename(projectPath) : "",
          });
          e.dataTransfer.effectAllowed = "copy";
          e.dataTransfer.setData("application/x-antigravity-conversation", payload);
          e.dataTransfer.setData("text/plain", zh.renderConversationRow(displayTitle(), conv.cascadeId));
        }}
        role="button"
        aria-selected={isChecked()}
        tabIndex={0}
        onMouseDown={(e) => {
          if (!isEditing() && (e.shiftKey || isToggleModifier(e))) {
            e.preventDefault();
          }
        }}
        onFocus={() => {
          setSelection((prev) =>
            prev.focusedId === conv.cascadeId
              ? prev
              : {
                  ...prev,
                  focusedId: conv.cascadeId,
                  anchorId: prev.anchorId ?? conv.cascadeId,
                },
          );
        }}
        onClick={(e) => handleRowClick(e)}
        onContextMenu={(e) =>
          openMenuFromMouse(e, resolveConversationMenuTarget(projectPath, conv, workspaceId))
        }
        onKeyDown={(e) => handleRowKeyDown(e)}
      >
        <Show when={multiSelectActive()}>
          <button
            type="button"
            class="ag-tree-checkbox"
            classList={{ "is-checked": isChecked() }}
            aria-label={isChecked() ? zh.agTreeCheckbox : zh.agTreeCheckbox2}
            aria-pressed={isChecked()}
            onClick={(e) => {
              e.stopPropagation();
              toggleSelectId(conv.cascadeId, e.shiftKey);
            }}
          >
            <Show when={isChecked()} fallback={<Square size={13} />}>
              <CheckSquare size={13} />
            </Show>
          </button>
        </Show>

        <Show when={conv.pinned}>
          <Pin size={10} class="ag-tree-pin-icon" aria-label={zh.renderConversationRowAriaLabel} />
        </Show>

        <Show when={badge() !== "idle"}>
          <span
            class="ag-tree-status-dot"
            classList={{
              "is-running": badge() === "running",
              "is-background": badge() === "background",
              "is-standby": badge() === "standby",
              "is-approval": badge() === "awaitingApproval",
              "is-unread": badge() === "unread",
              "is-error": badge() === "error",
            }}
            title={
              badge() === "awaitingApproval"
                ? commonText.awaitingApproval
                : badge() === "running"
                  ? commonText.running
                  : badge() === "background"
                    ? props.conversationStatusTooltips?.[conv.cascadeId]
                      || (conv.swarm?.state === "working"
                        ? `蜂群工作中（${conv.swarm.workingCount} 工作中，${conv.swarm.standbyCount} 待机）`
                        : "后台任务运行中")
                    : badge() === "standby"
                      ? conv.swarm?.state === "standby"
                        ? `蜂群待机中（${conv.swarm.standbyCount} 名成员等待唤醒）`
                        : "蜂群待机中"
                      : badge() === "unread"
                        ? zh.agTreeStatusDot3
                        : zh.agTreeStatusDot4
            }
          />
        </Show>

        <Show
          when={isEditing()}
          fallback={<span class="ag-tree-conv-title">{displayTitle()}</span>}
        >
          <input
            type="text"
            class="ag-tree-inline-input"
            aria-label={zh.renderConversationRowAriaLabel2}
            value={editingConvDraft()}
            ref={(el) => {
              queueMicrotask(() => {
                if (!el.isConnected) return;
                el.focus();
                el.select();
              });
            }}
            onInput={(e) => setEditingConvDraft(e.currentTarget.value)}
            onClick={(e) => e.stopPropagation()}
            onKeyDown={(e) => {
              e.stopPropagation();
              if (e.key === "Enter") {
                e.preventDefault();
                commitConversationRename(conv);
              } else if (e.key === "Escape") {
                e.preventDefault();
                cancelConversationRename();
              }
            }}
            onBlur={() => commitConversationRename(conv)}
          />
        </Show>

        <Show
          when={
            !isEditing() && !multiSelectActive()
              ? resolveSidebarSwarmPill(props.hostOnline, conv.swarm)
              : null
          }
        >
          {(pill) => (
            <span class="ag-tree-swarm-pill is-working" title={pill().title}>
              {pill().label}
            </span>
          )}
        </Show>

        <Show when={!isEditing() && !multiSelectActive()}>
          <span class="ag-tree-conv-trailing">
            <Show when={timeText()}>
              <span class="ag-tree-conv-time">{timeText()}</span>
            </Show>
            <span class="ag-tree-conv-actions">
              <button
                type="button"
                class="ag-tree-icon-btn"
                title={commonText.moreActions}
                aria-label={commonText.moreActions}
                onClick={(e) =>
                  openMenuFromButton(e, resolveConversationMenuTarget(projectPath, conv, workspaceId))
                }
              >
                <MoreHorizontal size={12} />
              </button>
            </span>
          </span>
        </Show>
      </div>
    );
  }

  return (
    <div
      ref={treeRootRef}
      class="ag-project-tree"
      data-host={props.hostAlias}
      onKeyDown={(e) => {
        if (e.key !== "Escape" || menuOpen()) return;
        const targetEl = e.target as HTMLElement | null;
        if (
          targetEl &&
          (targetEl.tagName === "INPUT" ||
            targetEl.tagName === "TEXTAREA" ||
            targetEl.isContentEditable)
        ) {
          return;
        }
        if (selectedCount() > 0 || multiSelectActive()) {
          e.preventDefault();
          e.stopPropagation();
          setMultiSelect(false);
        }
      }}
    >
      <Show when={showBatchBar()}>
        <div class="ag-tree-batch-bar" role="toolbar" aria-label={zh.ariaLabel}>
          <div class="ag-tree-batch-top">
            <button
              type="button"
              class="ag-tree-batch-selectall"
              onClick={toggleSelectAll}
              title={
                selectedCount() >= allSelectableIds().length && allSelectableIds().length > 0
                  ? zh.agTreeBatchSelectall
                  : zh.agTreeBatchSelectall2
              }
            >
              <Check size={12} />
              <span>{zh.span}{selectedCount()}{zh.span2}</span>
            </button>
            <button
              type="button"
              class="ag-tree-batch-cancel"
              onClick={() => setMultiSelect(false)}
            >
              {commonText.cancel}
            </button>
          </div>
          <div class="ag-tree-batch-actions">
            <button
              type="button"
              class="ag-tree-batch-btn"
              disabled={selectedCount() === 0}
              onClick={() => runBatchArchive(getSelectedValidIds())}
            >
              <Archive size={12} />
              <span>{zh.span3}</span>
            </button>
            <button
              type="button"
              class="ag-tree-batch-btn is-danger"
              disabled={selectedCount() === 0}
              onClick={() => runBatchDelete(getSelectedValidIds())}
            >
              <Trash2 size={12} />
              <span>{zh.span4}</span>
            </button>
          </div>
        </div>
      </Show>

      <div class="ag-tree-projects">
        <For each={orderedProjects()}>
          {(project) => {
            const wsKey = () => workspaceItemKey(project);
            const attached = () => workspaceAttachedPaths(project);
            const isMultiDir = () => attached().length > 1;
            const convs = createMemo(() => sortConversations(project.conversations));
            const collapsed = () => isProjectCollapsed(project);
            const showAll = () => isOverflowExpanded(wsKey());
            const visibleConvs = createMemo(() => {
              const list = convs();
              if (showAll() || list.length <= overflowLimit()) return list;
              return list.slice(0, overflowLimit());
            });
            const hiddenCount = createMemo(() =>
              Math.max(0, convs().length - visibleConvs().length),
            );
            const hasActiveInHidden = createMemo(() => {
              const sel = props.selectedCascadeId;
              if (!sel || hiddenCount() === 0) return false;
              return convs()
                .slice(overflowLimit())
                .some((c) => c.cascadeId === sel);
            });
            const isProjectActive = () => {
              if (props.selectedCascadeId) return false;
              if (props.selectedWorkspaceId && project.id) {
                return props.selectedWorkspaceId === project.id;
              }
              return props.selectedProjectPath === project.path;
            };
            const isRenamingProject = () => editingProjectPath() === wsKey();
            const displayLabel = () => project.alias?.trim() || pathBasename(project.path);
            const collapsedProjectBadge = createMemo<ConversationStatusBadge>(() => {
              if (!collapsed()) return "idle";
              let best: ConversationStatusBadge = "idle";
              for (const c of convs()) {
                const st = resolveConversationStatus(c);
                if (st === "awaitingApproval") return "awaitingApproval";
                if (st === "running") best = "running";
                else if (st === "background" && best !== "running") best = "background";
                else if (st === "standby" && best !== "running" && best !== "background") best = "standby";
                else if (st === "unread" && best === "idle") best = "unread";
              }
              return best;
            });

            return (
              <div class="ag-tree-project-block">
                <div
                  class="ag-tree-project-row"
                  classList={{
                    "is-active": isProjectActive(),
                    "is-pinned": Boolean(project.pinned),
                  }}
                  onContextMenu={(e) => openMenuFromMouse(e, { kind: "project", project })}
                >
                  <button
                    type="button"
                    class="ag-tree-caret"
                    aria-label={collapsed() ? zh.agTreeCaret : zh.agTreeCaret2}
                    aria-expanded={!collapsed()}
                    onClick={(e) => {
                      e.stopPropagation();
                      toggleProjectCollapse(project);
                    }}
                  >
                    <Show when={collapsed()} fallback={<ChevronDown size={13} />}>
                      <ChevronRight size={13} />
                    </Show>
                  </button>

                  <Show
                    when={isRenamingProject()}
                    fallback={
                      <button
                        type="button"
                        class="ag-tree-project-main"
                        title={buildWorkspaceTooltip(project, displayLabel())}
                        onClick={() => props.onSelectProject?.(project.path, project.id)}
                      >
                        <Show
                          when={isMultiDir()}
                          fallback={<Folder size={14} class="ag-tree-folder-icon" />}
                        >
                          <Layers size={14} class="ag-tree-folder-icon is-multi" />
                        </Show>
                        <span class="ag-tree-project-name">{displayLabel()}</span>
                        <Show when={isMultiDir()}>
                          <span
                            class="ag-tree-multi-badge"
                            title={buildWorkspaceTooltip(project, displayLabel())}
                          >
                            {attached().length}
                          </span>
                        </Show>
                        <Show when={project.pinned}>
                          <Pin size={10} class="ag-tree-project-pin" aria-label={zh.ariaLabel2} />
                        </Show>
                        <Show when={collapsedProjectBadge() !== "idle"}>
                          <span
                            class="ag-tree-status-dot"
                            classList={{
                              "is-running": collapsedProjectBadge() === "running",
                              "is-background": collapsedProjectBadge() === "background",
                              "is-standby": collapsedProjectBadge() === "standby",
                              "is-approval": collapsedProjectBadge() === "awaitingApproval",
                              "is-unread": collapsedProjectBadge() === "unread",
                            }}
                            title={
                              collapsedProjectBadge() === "awaitingApproval"
                                ? commonText.awaitingApproval
                                : collapsedProjectBadge() === "running"
                                  ? commonText.running
                                  : collapsedProjectBadge() === "background"
                                    ? "后台任务运行中"
                                    : collapsedProjectBadge() === "standby"
                                      ? "蜂群待机中"
                                      : zh.agTreeStatusDot3
                            }
                          />
                        </Show>
                        <Show when={convs().length > 0}>
                          <span class="ag-tree-conv-count">{convs().length}</span>
                        </Show>
                      </button>
                    }
                  >
                    <div class="ag-tree-project-rename-wrap">
                      <Folder size={14} class="ag-tree-folder-icon" />
                      <input
                        type="text"
                        class="ag-tree-inline-input"
                        aria-label={zh.ariaLabel3}
                        placeholder={pathBasename(project.path)}
                        value={editingProjectDraft()}
                        ref={(el) => {
                          queueMicrotask(() => {
                            if (!el.isConnected) return;
                            el.focus();
                            el.select();
                          });
                        }}
                        onInput={(e) => setEditingProjectDraft(e.currentTarget.value)}
                        onClick={(e) => e.stopPropagation()}
                        onKeyDown={(e) => {
                          e.stopPropagation();
                          if (e.key === "Enter") {
                            e.preventDefault();
                            commitProjectAliasRename(project);
                          } else if (e.key === "Escape") {
                            e.preventDefault();
                            cancelProjectAliasRename();
                          }
                        }}
                        onBlur={() => commitProjectAliasRename(project)}
                      />
                    </div>
                  </Show>

                  <Show when={!isRenamingProject()}>
                    <div class="ag-tree-project-actions">
                      <Show when={props.hostOnline}>
                        <button
                          type="button"
                          class="ag-tree-icon-btn"
                          title={zh.title}
                          aria-label={zh.title}
                          onClick={(e) => {
                            e.stopPropagation();
                            props.onNewChatInProject?.(project.path, project.id);
                          }}
                        >
                          <Plus size={13} />
                        </button>
                      </Show>
                      <button
                        type="button"
                        class="ag-tree-icon-btn"
                        title={zh.title2}
                        aria-label={zh.title2}
                        onClick={(e) => openMenuFromButton(e, { kind: "project", project })}
                      >
                        <MoreHorizontal size={13} />
                      </button>
                    </div>
                  </Show>
                </div>

                <Show when={!collapsed() && convs().length > 0}>
                  <div class="ag-tree-conv-list">
                    <For each={visibleConvs()}>
                      {(conv) => renderConversationRow(project.path, conv, project.id)}
                    </For>
                    <Show when={convs().length > overflowLimit()}>
                      <button
                        type="button"
                        class="ag-tree-overflow-toggle"
                        onClick={() => toggleOverflowExpanded(wsKey())}
                      >
                        <Show
                          when={showAll()}
                          fallback={
                            <>
                              <span>{zh.span5}{hiddenCount()}{zh.span6}</span>
                              <Show when={hasActiveInHidden()}>
                                <span class="ag-tree-overflow-active-dot" aria-hidden="true" />
                              </Show>
                            </>
                          }
                        >
                          <span>{commonText.collapse}</span>
                        </Show>
                      </button>
                    </Show>
                  </div>
                </Show>
              </div>
            );
          }}
        </For>

        <Show when={unmappedActive().length > 0}>
          {(() => {
            const unmappedKey = "__unmapped__";
            const showAllUnmapped = () => isOverflowExpanded(unmappedKey);
            const visibleUnmapped = createMemo(() => {
              const list = unmappedActive();
              if (showAllUnmapped() || list.length <= overflowLimit()) return list;
              return list.slice(0, overflowLimit());
            });
            const hiddenUnmapped = createMemo(() =>
              Math.max(0, unmappedActive().length - visibleUnmapped().length),
            );

            return (
              <div class="ag-tree-project-block ag-tree-unmapped-block">
                <div class="ag-tree-unmapped-row">
                  <button
                    type="button"
                    class="ag-tree-unmapped-head"
                    aria-expanded={!unmappedCollapsed()}
                    onClick={() => setUnmappedCollapsed((v) => !v)}
                  >
                    <Show when={unmappedCollapsed()} fallback={<ChevronDown size={12} />}>
                      <ChevronRight size={12} />
                    </Show>
                    <History size={12} />
                    <span>{zh.span8}</span>
                    <span class="ag-tree-conv-count">{unmappedActive().length}</span>
                  </button>
                  <Show when={props.hostOnline && props.onNewUnmappedChat}>
                    <button
                      type="button"
                      class="ag-tree-icon-btn ag-tree-unmapped-add"
                      title={zh.newUnmappedChat}
                      aria-label={zh.newUnmappedChat}
                      onClick={(e) => {
                        e.stopPropagation();
                        props.onNewUnmappedChat?.();
                      }}
                    >
                      <Plus size={13} />
                    </button>
                  </Show>
                </div>
                <Show when={!unmappedCollapsed()}>
                  <div class="ag-tree-conv-list">
                    <For each={visibleUnmapped()}>
                      {(conv) =>
                        renderConversationRow(conv.workspacePaths[0] ?? "", conv)
                      }
                    </For>
                    <Show when={unmappedActive().length > overflowLimit()}>
                      <button
                        type="button"
                        class="ag-tree-overflow-toggle"
                        onClick={() => toggleOverflowExpanded(unmappedKey)}
                      >
                        {showAllUnmapped() ? commonText.collapse : zh.agTreeOverflowToggle(hiddenUnmapped())}
                      </button>
                    </Show>
                  </div>
                </Show>
              </div>
            );
          })()}
        </Show>
      </div>

      <Show when={archivedList().length > 0}>
        <div class="ag-tree-archived-drawer" classList={{ "is-open": archivedOpen() }}>
          <button
            type="button"
            class="ag-tree-archived-toggle"
            aria-expanded={archivedOpen()}
            onClick={() => setArchivedOpen((v) => !v)}
          >
            <Show when={archivedOpen()} fallback={<ChevronRight size={13} />}>
              <ChevronDown size={13} />
            </Show>
            <Archive size={13} class="ag-tree-archived-icon" />
            <span class="ag-tree-archived-label">{zh.agTreeArchivedLabel}{archivedList().length})</span>
          </button>

          <Show when={archivedOpen()}>
            <div class="ag-tree-archived-body">
              <div class="ag-tree-archived-filter">
                <Search size={12} class="ag-tree-archived-search-icon" />
                <input
                  type="text"
                  class="ag-tree-archived-input"
                  placeholder={zh.placeholder}
                  aria-label={zh.ariaLabel4}
                  value={archivedFilter()}
                  onInput={(e) => setArchivedFilter(e.currentTarget.value)}
                />
                <Show when={archivedFilter().length > 0}>
                  <button
                    type="button"
                    class="ag-tree-icon-btn"
                    title={zh.title3}
                    aria-label={zh.title3}
                    onClick={() => setArchivedFilter("")}
                  >
                    <X size={11} />
                  </button>
                </Show>
              </div>

              <div class="ag-tree-archived-batch">
                <button
                  type="button"
                  class="ag-tree-archived-batch-btn"
                  onClick={() =>
                    void props.onUnarchiveAll?.(archivedList().map((c) => c.cascadeId))
                  }
                >
                  <ArchiveRestore size={11} />
                  <span>{zh.span9}</span>
                </button>
                <button
                  type="button"
                  class="ag-tree-archived-batch-btn is-danger"
                  onClick={() =>
                    void props.onClearArchived?.(archivedList().map((c) => c.cascadeId))
                  }
                >
                  <Trash2 size={11} />
                  <span>{zh.span10}</span>
                </button>
              </div>

              <div class="ag-tree-archived-list">
                <Show
                  when={filteredArchived().length > 0}
                  fallback={<div class="ag-tree-archived-empty">{zh.agTreeArchivedEmpty}</div>}
                >
                  <For each={filteredArchived()}>
                    {(conv) => (
                      <div
                        class="ag-tree-archived-row"
                        classList={{ "is-active": props.selectedCascadeId === conv.cascadeId }}
                        role="button"
                        tabIndex={0}
                        title={conv.title || UNTITLED_LABEL}
                        onClick={() =>
                          props.onSelectConversation?.(conv.workspacePaths[0] ?? "", conv)
                        }
                        onContextMenu={(e) =>
                          openMenuFromMouse(e, { kind: "archived", conv })
                        }
                        onKeyDown={(e) => {
                          if (e.target === e.currentTarget && (e.key === "Enter" || e.key === " ")) {
                            e.preventDefault();
                            props.onSelectConversation?.(conv.workspacePaths[0] ?? "", conv);
                          }
                        }}
                      >
                        <span class="ag-tree-archived-title">
                          {conv.title || UNTITLED_LABEL}
                        </span>
                        <span class="ag-tree-archived-actions">
                          <button
                            type="button"
                            class="ag-tree-icon-btn"
                            title={zh.contextMenuItemsLabel9}
                            aria-label={zh.contextMenuItemsLabel9}
                            onClick={(e) => {
                              e.stopPropagation();
                              void props.onArchiveConversation?.(conv, false);
                            }}
                          >
                            <ArchiveRestore size={11} />
                          </button>
                          <button
                            type="button"
                            class="ag-tree-icon-btn is-danger"
                            title={zh.contextMenuItemsLabel12}
                            aria-label={zh.contextMenuItemsLabel12}
                            onClick={(e) => {
                              e.stopPropagation();
                              void props.onDeleteConversation?.(conv);
                            }}
                          >
                            <Trash2 size={11} />
                          </button>
                        </span>
                      </div>
                    )}
                  </For>
                </Show>
              </div>
            </div>
          </Show>
        </div>
      </Show>

      <ContextMenu
        open={menuOpen()}
        anchor={menuAnchor()}
        items={contextMenuItems()}
        onClose={() => setMenuOpen(false)}
      />
    </div>
  );
}
