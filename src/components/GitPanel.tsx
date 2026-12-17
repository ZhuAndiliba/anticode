import { invoke } from "@tauri-apps/api/core";
import {
  Archive,
  ArrowDown,
  ArrowUp,
  Check,
  ChevronDown,
  ChevronRight,
  ExternalLink,
  Folder,
  GitBranch,
  GitCommitHorizontal,
  History,
  Minus,
  Plus,
  RefreshCw,
  RotateCcw,
  Sparkles,
  Star,
  Trash2,
  Undo2,
  X,
} from "lucide-solid";
import { For, Show, createEffect, createMemo, createSignal, onCleanup, type JSX } from "solid-js";
import { commonText, gitPanel as copy } from "../locales/zh-CN";
import { askConfirm } from "./ConfirmDialog";
import { unifiedLines } from "./DiffReview";
import { FileTypeIcon } from "./FileTypeIcon";
import "./GitPanel.css";
import { gitPanelText as zh } from "../locales/zh-CN";
import { splitFilePath } from "../lib/paths";
import { buildWorkspaceRootEntries } from "../lib/workspaces";
import type { GitFileEntry, GitStatusSummary } from "../types";

export type GitFileDiff = {
  path: string;
  originalContent: string;
  modifiedContent: string;
  additions: number;
  deletions: number;
};

export type GitBranchInfo = {
  name: string;
  current: boolean;
  upstream?: string | null;
};

export type GitCommitResult = {
  hash: string;
  summary: string;
};

export type GitCommitEntry = {
  hash: string;
  shortHash: string;
  summary: string;
  author: string;
  relativeTime: string;
  refs: string[];
};

export type GitCommitFile = {
  path: string;
  status: string;
  additions: number;
  deletions: number;
};

export type GitStashEntry = {
  index: string;
  message: string;
  branch: string;
};

export type GitPanelProps = {
  host: string;
  project: string;
  roots?: readonly string[];
  visible?: boolean;
  connected?: boolean;
  onOpenGitDiff?: (diff: GitFileDiff & { staged: boolean; rootPath?: string }) => void;
  onOpenFile?: (path: string, rootPath?: string) => void;
  onDraftCommitMessage?: (diffSummary: string) => Promise<string> | string;
};

type SectionKey = "staged" | "unstaged" | "untracked" | "stashes" | "commits";

function refBadgeMeta(rawRef: string): { label: string; tone: "head" | "branch" | "remote" | "tag" } {
  const trimmed = rawRef.trim();
  if (trimmed === "HEAD") {
    return { label: "HEAD", tone: "head" };
  }
  if (trimmed.startsWith("tag:")) {
    return { label: trimmed.slice(4).trim() || trimmed, tone: "tag" };
  }
  if (trimmed.includes("/")) {
    return { label: trimmed, tone: "remote" };
  }
  return { label: trimmed, tone: "branch" };
}

function statusBadgeInfo(raw: string): { code: string; tone: "added" | "modified" | "deleted" | "renamed" | "untracked" } {
  const upper = (raw || "M").trim().toUpperCase();
  if (upper === "?" || upper === "??" || upper === "U" || upper === "UNTRACKED") {
    return { code: "U", tone: "untracked" };
  }
  if (upper.startsWith("A")) return { code: "A", tone: "added" };
  if (upper.startsWith("D")) return { code: "D", tone: "deleted" };
  if (upper.startsWith("R")) return { code: "R", tone: "renamed" };
  return { code: upper.slice(0, 1) || "M", tone: "modified" };
}

function buildLocalCommitFallback(status: GitStatusSummary): string {
  const target = status.staged.length > 0 ? status.staged : [...status.unstaged, ...status.untracked];
  if (target.length === 0) return "";
  const names = target.slice(0, 3).map((entry) => splitFilePath(entry.path).name);
  const allAdded = target.every((e) => statusBadgeInfo(e.status).tone === "added" || statusBadgeInfo(e.status).tone === "untracked");
  const prefix = allAdded ? "feat" : "chore";
  if (target.length === 1) {
    return copy.updateOne(prefix, names[0]);
  }
  const suffix = target.length > 3 ? copy.moreFiles(target.length) : "";
  return copy.updateMany(prefix, names.join("、"), suffix);
}

function buildDiffSummaryText(status: GitStatusSummary): string {
  const formatList = (label: string, items: GitFileEntry[]) => {
    if (!items.length) return "";
    const lines = items
      .slice(0, 40)
      .map((item) => `  - [${statusBadgeInfo(item.status).code}] ${item.path} (+${item.additions} -${item.deletions})`);
    return `${label} (${items.length}):\n${lines.join("\n")}`;
  };
  const blocks = [
    copy.branchSummary(status.branch || "(detached)"),
    formatList(copy.stagedChanges, status.staged),
    formatList(copy.unstagedChanges, status.unstaged),
    formatList(copy.untrackedFiles, status.untracked),
  ].filter(Boolean);
  return blocks.join("\n\n");
}

export function GitPanel(props: GitPanelProps): JSX.Element {
  const [status, setStatus] = createSignal<GitStatusSummary | null>(null);
  const [branches, setBranches] = createSignal<GitBranchInfo[]>([]);
  const [branchMenuOpen, setBranchMenuOpen] = createSignal(false);
  const [branchFilter, setBranchFilter] = createSignal("");
  const [newBranchName, setNewBranchName] = createSignal("");
  const [loadingBranches, setLoadingBranches] = createSignal(false);

  const [commitMessage, setCommitMessage] = createSignal("");
  const [commitBoxOpen, setCommitBoxOpen] = createSignal(false);
  const [drafting, setDrafting] = createSignal(false);

  const [collapsed, setCollapsed] = createSignal<Record<SectionKey, boolean>>({
    staged: false,
    unstaged: false,
    untracked: false,
    stashes: false,
    commits: false,
  });

  const [busyOp, setBusyOp] = createSignal<
    "" | "refresh" | "pull" | "push" | "commit" | "checkout" | "stage" | "stash"
  >("");
  const [error, setError] = createSignal("");
  const [notice, setNotice] = createSignal("");

  const [selectedFile, setSelectedFile] = createSignal<{ path: string; staged: boolean } | null>(null);
  const [selectedCommitFile, setSelectedCommitFile] = createSignal<{ hash: string; path: string } | null>(null);
  const [inlineDiff, setInlineDiff] = createSignal<(GitFileDiff & { staged: boolean; tagLabel?: string }) | null>(null);
  const [loadingDiff, setLoadingDiff] = createSignal(false);

  const [commits, setCommits] = createSignal<GitCommitEntry[]>([]);
  const [loadingCommits, setLoadingCommits] = createSignal(false);
  const [historyUnavailable, setHistoryUnavailable] = createSignal(false);
  const [expandedCommits, setExpandedCommits] = createSignal<Record<string, boolean>>({});
  const [commitFilesMap, setCommitFilesMap] = createSignal<Record<string, GitCommitFile[]>>({});
  const [loadingCommitFiles, setLoadingCommitFiles] = createSignal<Record<string, boolean>>({});
  const [commitFilesError, setCommitFilesError] = createSignal<Record<string, string>>({});

  const [stashes, setStashes] = createSignal<GitStashEntry[]>([]);
  const [selectedRoot, setSelectedRoot] = createSignal<string>(props.project);

  const rootEntries = createMemo(() =>
    buildWorkspaceRootEntries(props.roots && props.roots.length > 0 ? props.roots : props.project ? [props.project] : []),
  );
  const isMultiRoot = () => rootEntries().length > 1;
  createEffect(() => {
    const entries = rootEntries();
    const cur = selectedRoot();
    if (!cur || !entries.some((e) => e.path === cur)) {
      setSelectedRoot(props.project || entries[0]?.path || "");
    }
  });
  const activeProject = () => selectedRoot() || props.project;

  let statusSeq = 0;
  // Only the most recently requested diff may be shown.
  let diffSeq = 0;
  let noticeTimer: ReturnType<typeof setTimeout> | undefined;

  const isVisible = () => props.visible !== false;
  const isConnected = () => props.connected !== false;

  function flashNotice(message: string) {
    setNotice(message);
    if (noticeTimer) clearTimeout(noticeTimer);
    noticeTimer = setTimeout(() => setNotice(""), 3200);
  }

  onCleanup(() => {
    if (noticeTimer) clearTimeout(noticeTimer);
  });

  async function refreshStatus(silent = false) {
    const project = activeProject();
    if (!props.host || !project || !isConnected()) return;
    const token = ++statusSeq;
    const host = props.host;
    if (!silent) {
      setBusyOp("refresh");
      setLoadingCommits(true);
    }
    setError("");
    try {
      const [statusRes, logRes, stashRes] = await Promise.allSettled([
        invoke<GitStatusSummary>("git_status", { host, project }),
        invoke<GitCommitEntry[]>("git_log", { host, project, limit: 25 }),
        invoke<GitStashEntry[]>("git_stash_list", { host, project }),
      ]);
      if (token !== statusSeq) return;

      if (statusRes.status === "rejected") {
        setError(zh.refreshStatus(String(statusRes.reason)));
        return;
      }

      const summary = statusRes.value;
      setStatus(summary);
      if (!summary.isRepo) {
        setCommits([]);
        setStashes([]);
        setHistoryUnavailable(false);
        return;
      }

      if (logRes.status === "fulfilled") {
        setCommits(Array.isArray(logRes.value) ? logRes.value : []);
        setHistoryUnavailable(false);
      } else {
        setCommits([]);
        setHistoryUnavailable(true);
      }

      if (stashRes.status === "fulfilled") {
        setStashes(Array.isArray(stashRes.value) ? stashRes.value : []);
      } else {
        setStashes([]);
      }
    } catch (err) {
      if (token !== statusSeq) return;
      setError(copy.statusError(String(err)));
    } finally {
      if (token === statusSeq) {
        if (!silent) setBusyOp("");
        setLoadingCommits(false);
      }
    }
  }

  // Refresh whenever panel becomes visible or active project/root changes
  createEffect(() => {
    const visible = isVisible();
    const connected = isConnected();
    const host = props.host;
    const project = activeProject();
    if (!visible || !connected || !host || !project) return;
    diffSeq++;
    setLoadingDiff(false);
    setInlineDiff(null);
    setSelectedFile(null);
    setSelectedCommitFile(null);
    setBranchMenuOpen(false);
    setCommitBoxOpen(false);
    setExpandedCommits({});
    setCommitFilesMap({});
    setLoadingCommitFiles({});
    setCommitFilesError({});
    void refreshStatus();
  });

  // Close branch menu on outside click / Escape
  createEffect(() => {
    if (!branchMenuOpen()) return;
    const onPointerDown = (event: MouseEvent) => {
      const target = event.target as HTMLElement | null;
      if (target?.closest(".git-branch-wrap")) return;
      setBranchMenuOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setBranchMenuOpen(false);
    };
    window.addEventListener("mousedown", onPointerDown, true);
    window.addEventListener("keydown", onKeyDown, true);
    onCleanup(() => {
      window.removeEventListener("mousedown", onPointerDown, true);
      window.removeEventListener("keydown", onKeyDown, true);
    });
  });

  async function openBranchDropdown() {
    const next = !branchMenuOpen();
    setBranchMenuOpen(next);
    if (!next) return;
    setBranchFilter("");
    setNewBranchName("");
    setLoadingBranches(true);
    try {
      const list = await invoke<GitBranchInfo[]>("git_branches", {
        host: props.host,
        project: activeProject(),
      });
      setBranches(Array.isArray(list) ? list : []);
    } catch (err) {
      setError(copy.branchesError(String(err)));
    } finally {
      setLoadingBranches(false);
    }
  }

  async function checkoutBranch(branchName: string, create: boolean) {
    const trimmed = branchName.trim();
    if (!trimmed || busyOp()) return;
    setBusyOp("checkout");
    setError("");
    try {
      await invoke("git_checkout", {
        host: props.host,
        project: activeProject(),
        branch: trimmed,
        create,
      });
      setBranchMenuOpen(false);
      setNewBranchName("");
      flashNotice(create ? copy.createdBranch(trimmed) : copy.switchedBranch(trimmed));
      await refreshStatus(true);
    } catch (err) {
      setError(copy.operationError(create ? copy.createBranch : copy.switchBranch, String(err)));
    } finally {
      setBusyOp("");
    }
  }

  async function runSync(kind: "pull" | "push") {
    if (busyOp()) return;
    setBusyOp(kind);
    setError("");
    try {
      await invoke(kind === "pull" ? "git_pull" : "git_push", {
        host: props.host,
        project: activeProject(),
      });
      flashNotice(kind === "pull" ? copy.pullComplete : copy.pushComplete);
      await refreshStatus(true);
    } catch (err) {
      setError(copy.operationError(kind === "pull" ? copy.pull : copy.push, String(err)));
    } finally {
      setBusyOp("");
    }
  }

  async function stagePaths(paths: string[]) {
    if (!paths.length || busyOp()) return;
    setBusyOp("stage");
    setError("");
    try {
      await invoke("git_stage", { host: props.host, project: activeProject(), paths });
      await refreshStatus(true);
    } catch (err) {
      setError(copy.stageError(String(err)));
    } finally {
      setBusyOp("");
    }
  }

  async function unstagePaths(paths: string[]) {
    if (!paths.length || busyOp()) return;
    setBusyOp("stage");
    setError("");
    try {
      await invoke("git_unstage", { host: props.host, project: activeProject(), paths });
      await refreshStatus(true);
    } catch (err) {
      setError(copy.unstageError(String(err)));
    } finally {
      setBusyOp("");
    }
  }

  async function discardFile(entry: GitFileEntry, untracked: boolean) {
    if (busyOp()) return;
    const confirmed = await askConfirm({
      title: untracked ? copy.deleteUntracked : copy.discardFile,
      message: untracked
        ? copy.confirmDeleteUntracked(entry.path)
        : copy.confirmDiscardFile(entry.path),
      confirmLabel: untracked ? commonText.confirmDelete : copy.discard,
      tone: "danger",
    });
    if (!confirmed) return;

    setBusyOp("stage");
    setError("");
    try {
      await invoke("git_discard_file", {
        host: props.host,
        project: activeProject(),
        path: entry.path,
      });
      if (inlineDiff()?.path === entry.path) setInlineDiff(null);
      flashNotice(untracked ? copy.deleted(entry.path) : copy.restored(entry.path));
      await refreshStatus(true);
    } catch (err) {
      setError(copy.discardError(String(err)));
    } finally {
      setBusyOp("");
    }
  }

  async function draftCommit() {
    const currentStatus = status();
    if (!currentStatus || drafting()) return;
    const total = currentStatus.staged.length + currentStatus.unstaged.length + currentStatus.untracked.length;
    if (total === 0) {
      flashNotice(copy.nothingToDraft);
      return;
    }

    setDrafting(true);
    setError("");
    try {
      if (props.onDraftCommitMessage) {
        const draft = await props.onDraftCommitMessage(buildDiffSummaryText(currentStatus));
        if (typeof draft === "string" && draft.trim()) {
          setCommitMessage(draft.trim());
        }
      } else {
        const fallback = buildLocalCommitFallback(currentStatus);
        if (fallback) setCommitMessage(fallback);
      }
    } catch (err) {
      setError(copy.draftError(String(err)));
    } finally {
      setDrafting(false);
    }
  }

  async function submitCommit() {
    const msg = commitMessage().trim();
    const currentStatus = status();
    if (!msg || !currentStatus || busyOp()) return;
    if (currentStatus.staged.length === 0) {
      setError(copy.stageBeforeCommit);
      return;
    }

    setBusyOp("commit");
    setError("");
    try {
      const res = await invoke<GitCommitResult>("git_commit", {
        host: props.host,
        project: activeProject(),
        message: msg,
      });
      setCommitMessage("");
      setInlineDiff(null);
      const shortHash = res?.hash ? res.hash.slice(0, 7) : "";
      flashNotice(shortHash ? copy.committedHash(shortHash) : copy.committed);
      await refreshStatus(true);
    } catch (err) {
      setError(copy.commitError(String(err)));
    } finally {
      setBusyOp("");
    }
  }

  async function openDiff(entry: GitFileEntry, staged: boolean) {
    setSelectedFile({ path: entry.path, staged });
    setSelectedCommitFile(null);
    setLoadingDiff(true);
    setError("");
    const token = ++diffSeq;
    const project = activeProject();
    try {
      const diff = await invoke<GitFileDiff>("git_file_diff", {
        host: props.host,
        project,
        path: entry.path,
        staged,
      });
      if (token !== diffSeq) return;
      const enriched = { ...diff, staged, rootPath: project };
      if (props.onOpenGitDiff) {
        props.onOpenGitDiff(enriched);
      } else {
        setInlineDiff(enriched);
      }
    } catch (err) {
      if (token === diffSeq) setError(copy.diffError(String(err)));
    } finally {
      if (token === diffSeq) setLoadingDiff(false);
    }
  }

  async function toggleCommitExpand(commit: GitCommitEntry) {
    const hash = commit.hash;
    const nextOpen = !expandedCommits()[hash];
    setExpandedCommits((prev) => ({ ...prev, [hash]: nextOpen }));
    if (!nextOpen) return;
    if (commitFilesMap()[hash] !== undefined || loadingCommitFiles()[hash]) return;

    const host = props.host;
    const project = activeProject();
    setLoadingCommitFiles((prev) => ({ ...prev, [hash]: true }));
    setCommitFilesError((prev) => ({ ...prev, [hash]: "" }));
    try {
      const files = await invoke<GitCommitFile[]>("git_commit_files", {
        host,
        project,
        hash,
      });
      setCommitFilesMap((prev) => ({
        ...prev,
        [hash]: Array.isArray(files) ? files : [],
      }));
    } catch (err) {
      setCommitFilesError((prev) => ({
        ...prev,
        [hash]: zh.toggleCommitExpandHash(String(err)),
      }));
    } finally {
      setLoadingCommitFiles((prev) => ({ ...prev, [hash]: false }));
    }
  }

  async function openCommitFileDiff(commit: GitCommitEntry, file: GitCommitFile) {
    setSelectedFile(null);
    setSelectedCommitFile({ hash: commit.hash, path: file.path });
    setLoadingDiff(true);
    setError("");
    const token = ++diffSeq;
    const project = activeProject();
    try {
      const diff = await invoke<GitFileDiff>("git_commit_file_diff", {
        host: props.host,
        project,
        hash: commit.hash,
        path: file.path,
      });
      if (token !== diffSeq) return;
      if (props.onOpenGitDiff) {
        props.onOpenGitDiff({ ...diff, staged: false, rootPath: project });
      } else {
        setInlineDiff({
          ...diff,
          staged: false,
          tagLabel: zh.openCommitFileDiffTagLabel(commit.shortHash),
        });
      }
    } catch (err) {
      if (token === diffSeq) setError(zh.openCommitFileDiff(String(err)));
    } finally {
      if (token === diffSeq) setLoadingDiff(false);
    }
  }

  async function applyStash(entry: GitStashEntry) {
    if (busyOp()) return;
    setBusyOp("stash");
    setError("");
    try {
      await invoke("git_stash_apply", {
        host: props.host,
        project: activeProject(),
        index: entry.index,
      });
      flashNotice(zh.applyStash(entry.index));
      await refreshStatus(true);
    } catch (err) {
      setError(zh.applyStash2(String(err)));
    } finally {
      setBusyOp("");
    }
  }

  async function dropStash(entry: GitStashEntry) {
    if (busyOp()) return;
    const confirmed = await askConfirm({
      title: zh.confirmedTitle,
      message: zh.confirmedMessage(entry.index, entry.message),
      confirmLabel: commonText.confirmDelete,
      tone: "danger",
    });
    if (!confirmed) return;

    setBusyOp("stash");
    setError("");
    try {
      await invoke("git_stash_drop", {
        host: props.host,
        project: activeProject(),
        index: entry.index,
      });
      flashNotice(zh.dropStash(entry.index));
      await refreshStatus(true);
    } catch (err) {
      setError(zh.dropStash2(String(err)));
    } finally {
      setBusyOp("");
    }
  }

  function toggleSection(key: SectionKey) {
    setCollapsed((prev) => ({ ...prev, [key]: !prev[key] }));
  }

  const filteredBranches = createMemo(() => {
    const q = branchFilter().trim().toLowerCase();
    const list = branches();
    if (!q) return list;
    return list.filter((b) => b.name.toLowerCase().includes(q));
  });

  const inlineDiffLines = createMemo(() => {
    const diff = inlineDiff();
    if (!diff) return [];
    let oldLine = 1;
    let newLine = 1;
    return unifiedLines(diff.originalContent, diff.modifiedContent).map((line) => {
      if (line.kind === "removed") return { ...line, oldLine: oldLine++, newLine: undefined };
      if (line.kind === "added") return { ...line, oldLine: undefined, newLine: newLine++ };
      return { ...line, oldLine: oldLine++, newLine: newLine++ };
    });
  });

  const totalChangedCount = createMemo(() => {
    const s = status();
    if (!s) return 0;
    return s.staged.length + s.unstaged.length + s.untracked.length;
  });

  function FileRow(rowProps: { entry: GitFileEntry; section: SectionKey }) {
    const parts = splitFilePath(rowProps.entry.path);
    const badge = statusBadgeInfo(rowProps.entry.status);
    const isStaged = rowProps.section === "staged";
    const isUntracked = rowProps.section === "untracked";
    const isSelected = () =>
      selectedFile()?.path === rowProps.entry.path && selectedFile()?.staged === isStaged;

    return (
      <div class="git-file-row" classList={{ selected: isSelected() }}>
        <button
          type="button"
          class="git-file-main"
          title={rowProps.entry.path}
          onClick={() => void openDiff(rowProps.entry, isStaged)}
        >
          <FileTypeIcon name={parts.name} size={14} />
          <span class="git-file-name">{parts.name}</span>
          <Show when={parts.dir}>
            <span class="git-file-dir">{parts.dir}</span>
          </Show>
          <Show when={rowProps.entry.additions > 0 || rowProps.entry.deletions > 0}>
            <span class="git-file-stats">
              <span class="add">+{rowProps.entry.additions}</span>
              <span class="sep">/</span>
              <span class="del">-{rowProps.entry.deletions}</span>
            </span>
          </Show>
          <span class={`git-status-badge tone-${badge.tone}`}>{badge.code}</span>
        </button>

        <div class="git-file-actions">
          <Show when={props.onOpenFile}>
            <button
              type="button"
              class="git-row-btn"
              title={copy.openInEditor}
              aria-label={copy.openFile(parts.name)}
              onClick={(e) => {
                e.stopPropagation();
                props.onOpenFile?.(rowProps.entry.path, activeProject());
              }}
            >
              <ExternalLink size={12} />
            </button>
          </Show>
          <Show
            when={isStaged}
            fallback={
              <>
                <button
                  type="button"
                  class="git-row-btn stage"
                  title={copy.stageFile}
                  aria-label={copy.stageNamedFile(parts.name)}
                  disabled={!!busyOp()}
                  onClick={(e) => {
                    e.stopPropagation();
                    void stagePaths([rowProps.entry.path]);
                  }}
                >
                  <Plus size={13} />
                </button>
                <button
                  type="button"
                  class="git-row-btn danger"
                  title={isUntracked ? copy.deleteUntracked : copy.discardFileChange}
                  aria-label={isUntracked ? copy.deleteNamedFile(parts.name) : copy.discardNamedFile(parts.name)}
                  disabled={!!busyOp()}
                  onClick={(e) => {
                    e.stopPropagation();
                    void discardFile(rowProps.entry, isUntracked);
                  }}
                >
                  {isUntracked ? <Trash2 size={12} /> : <Undo2 size={12} />}
                </button>
              </>
            }
          >
            <button
              type="button"
              class="git-row-btn"
              title={copy.unstage}
              aria-label={copy.unstageNamedFile(parts.name)}
              disabled={!!busyOp()}
              onClick={(e) => {
                e.stopPropagation();
                void unstagePaths([rowProps.entry.path]);
              }}
            >
              <Minus size={13} />
            </button>
          </Show>
        </div>
      </div>
    );
  }

  return (
    <section
      class="git-panel"
      hidden={!isVisible()}
      aria-label={copy.sourceControl}
      aria-busy={!!busyOp() || loadingDiff()}
    >
      <Show when={isMultiRoot()}>
        <div class="git-root-switcher" role="tablist" aria-label="切换 Git 仓库目录">
          <For each={rootEntries()}>
            {(entry) => (
              <button
                type="button"
                role="tab"
                class="git-root-tab"
                classList={{ active: activeProject() === entry.path }}
                aria-selected={activeProject() === entry.path}
                title={entry.isPrimary ? `${entry.path}（主目录）` : entry.path}
                onClick={() => setSelectedRoot(entry.path)}
              >
                <Folder size={12} />
                <span>{entry.label}</span>
                <Show when={entry.isPrimary}>
                  <Star size={10} class="git-root-primary-star" />
                </Show>
              </button>
            )}
          </For>
        </div>
      </Show>
      <header class="git-header">
        <div class="git-branch-wrap">
          <button
            type="button"
            class="git-branch-btn"
            disabled={!isConnected() || !status()?.isRepo}
            aria-expanded={branchMenuOpen()}
            title={copy.selectBranch}
            onClick={() => void openBranchDropdown()}
          >
            <GitBranch size={14} />
            <span class="git-branch-name">{status()?.branch || "Git"}</span>
            <ChevronDown size={13} />
          </button>

          <Show when={status()?.isRepo && ((status()?.ahead ?? 0) > 0 || (status()?.behind ?? 0) > 0)}>
            <div class="git-ahead-behind">
              <Show when={(status()?.ahead ?? 0) > 0}>
                <span class="git-sync-pill ahead" title={copy.ahead(status()!.ahead)}>
                  <ArrowUp size={11} />
                  {status()!.ahead}
                </span>
              </Show>
              <Show when={(status()?.behind ?? 0) > 0}>
                <span class="git-sync-pill behind" title={copy.behind(status()!.behind)}>
                  <ArrowDown size={11} />
                  {status()!.behind}
                </span>
              </Show>
            </div>
          </Show>

          <Show when={branchMenuOpen()}>
            <div class="git-branch-popover" role="dialog" aria-label={copy.branchManagement}>
              <input
                type="search"
                class="git-branch-filter"
                placeholder={copy.filterBranches}
                value={branchFilter()}
                onInput={(e) => setBranchFilter(e.currentTarget.value)}
              />
              <div class="git-branch-list">
                <Show
                  when={!loadingBranches()}
                  fallback={<div class="git-branch-empty">{copy.loadingBranches}</div>}
                >
                  <Show
                    when={filteredBranches().length > 0}
                    fallback={<div class="git-branch-empty">{copy.noMatchingBranch}</div>}
                  >
                    <For each={filteredBranches()}>
                      {(branch) => (
                        <button
                          type="button"
                          class="git-branch-item"
                          classList={{ current: branch.current }}
                          disabled={branch.current || !!busyOp()}
                          onClick={() => void checkoutBranch(branch.name, false)}
                        >
                          <span class="git-branch-check">
                            <Show when={branch.current}>
                              <Check size={12} />
                            </Show>
                          </span>
                          <span class="git-branch-item-name">{branch.name}</span>
                          <Show when={branch.upstream}>
                            <span class="git-branch-upstream">{branch.upstream}</span>
                          </Show>
                        </button>
                      )}
                    </For>
                  </Show>
                </Show>
              </div>
              <form
                class="git-branch-create"
                onSubmit={(e) => {
                  e.preventDefault();
                  void checkoutBranch(newBranchName(), true);
                }}
              >
                <input
                  type="text"
                  placeholder={copy.newBranchName}
                  value={newBranchName()}
                  onInput={(e) => setNewBranchName(e.currentTarget.value)}
                />
                <button
                  type="submit"
                  class="git-branch-create-btn"
                  disabled={!newBranchName().trim() || !!busyOp()}
                >
                  {commonText.create}
                </button>
              </form>
            </div>
          </Show>
        </div>

        <div class="git-header-actions">
          <button
            type="button"
            class="git-icon-btn"
            title={copy.pullTitle}
            aria-label={copy.pull}
            disabled={!isConnected() || !status()?.isRepo || !!busyOp()}
            onClick={() => void runSync("pull")}
          >
            <ArrowDown size={14} />
          </button>
          <button
            type="button"
            class="git-icon-btn"
            title={copy.pushTitle}
            aria-label={copy.push}
            disabled={!isConnected() || !status()?.isRepo || !!busyOp()}
            onClick={() => void runSync("push")}
          >
            <ArrowUp size={14} />
          </button>
          <button
            type="button"
            class="git-icon-btn"
            title={copy.refreshStatus}
            aria-label={copy.refreshStatus}
            disabled={!isConnected() || !!busyOp()}
            onClick={() => void refreshStatus()}
          >
            <RefreshCw size={14} classList={{ spin: busyOp() === "refresh" }} />
          </button>
        </div>
      </header>

      <Show when={error()}>
        <div class="git-banner error" role="alert">
          <span>{error()}</span>
          <button type="button" class="git-icon-btn" aria-label={copy.dismissError} onClick={() => setError("")}>
            <X size={13} />
          </button>
        </div>
      </Show>

      <Show when={notice()}>
        <div class="git-banner success" role="status">
          <span>{notice()}</span>
          <button type="button" class="git-icon-btn" aria-label={commonText.dismissNotice} onClick={() => setNotice("")}>
            <X size={13} />
          </button>
        </div>
      </Show>

      <Show
        when={isConnected()}
        fallback={<div class="git-empty">{copy.connectFirst}</div>}
      >
        <Show
          when={status()}
          fallback={<div class="git-empty">{copy.loadingStatus}</div>}
        >
          {(summary) => (
            <Show
              when={summary().isRepo}
              fallback={
                <div class="git-empty">
                  <div class="git-empty-icon">
                    <GitBranch size={20} />
                  </div>
                  <strong>{copy.notARepository}</strong>
                  <span>{copy.repositoryHint}</span>
                </div>
              }
            >
              <Show when={totalChangedCount() === 0}>
                <div class="git-clean-strip" role="status">
                  <div class="git-clean-strip-main">
                    <span class="git-clean-check" aria-hidden="true">
                      <Check size={12} />
                    </span>
                    <span class="git-clean-text">
                      {zh.gitCleanText}<strong>{summary().branch || "HEAD"}</strong>
                    </span>
                  </div>
                  <button
                    type="button"
                    class="git-clean-commit-toggle"
                    aria-expanded={commitBoxOpen()}
                    title={commitBoxOpen() ? zh.gitCleanCommitToggle : zh.gitCleanCommitToggle2}
                    onClick={() => setCommitBoxOpen((prev) => !prev)}
                  >
                    <GitCommitHorizontal size={12} />
                    <span>{commitBoxOpen() ? commonText.collapse : copy.commit}</span>
                  </button>
                </div>
              </Show>

              <Show when={totalChangedCount() > 0 || commitBoxOpen()}>
                <div class="git-commit-box">
                  <textarea
                    class="git-commit-input"
                    rows={3}
                    placeholder={zh.placeholder}
                    aria-label={zh.ariaLabel}
                    value={commitMessage()}
                    disabled={busyOp() === "commit"}
                    onInput={(e) => setCommitMessage(e.currentTarget.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
                        e.preventDefault();
                        void submitCommit();
                      }
                    }}
                  />
                  <div class="git-commit-actions">
                    <button
                      type="button"
                      class="git-draft-btn"
                      title={zh.title}
                      disabled={drafting() || totalChangedCount() === 0}
                      onClick={() => void draftCommit()}
                    >
                      <Sparkles size={13} classList={{ spin: drafting() }} />
                      <span>{drafting() ? zh.span2 : zh.span3}</span>
                    </button>
                    <button
                      type="button"
                      class="primary git-commit-btn"
                      disabled={!commitMessage().trim() || summary().staged.length === 0 || !!busyOp()}
                      title={summary().staged.length === 0 ? zh.primary : zh.primary2}
                      onClick={() => void submitCommit()}
                    >
                      <GitCommitHorizontal size={14} />
                      <span>{busyOp() === "commit" ? zh.span4 : zh.span5}</span>
                    </button>
                  </div>
                </div>
              </Show>

              <div class="git-sections">
                <Show when={totalChangedCount() > 0}>
                  {/* Staged Changes */}
                  <div class="git-section">
                    <div class="git-section-header">
                      <button
                        type="button"
                        class="git-section-toggle"
                        aria-expanded={!collapsed().staged}
                        onClick={() => toggleSection("staged")}
                      >
                        {collapsed().staged ? <ChevronRight size={13} /> : <ChevronDown size={13} />}
                        <span>{copy.stagedChanges}</span>
                        <span class="git-section-count">{summary().staged.length}</span>
                      </button>
                      <Show when={summary().staged.length > 0}>
                        <button
                          type="button"
                          class="git-icon-btn"
                          title={copy.unstageAll}
                          aria-label={copy.unstageAll}
                          disabled={!!busyOp()}
                          onClick={() => void unstagePaths(summary().staged.map((f) => f.path))}
                        >
                          <Minus size={13} />
                        </button>
                      </Show>
                    </div>
                    <Show when={!collapsed().staged && summary().staged.length > 0}>
                      <div class="git-section-list">
                        <For each={summary().staged}>
                          {(entry) => <FileRow entry={entry} section="staged" />}
                        </For>
                      </div>
                    </Show>
                  </div>

                  {/* Unstaged Changes */}
                  <div class="git-section">
                    <div class="git-section-header">
                      <button
                        type="button"
                        class="git-section-toggle"
                        aria-expanded={!collapsed().unstaged}
                        onClick={() => toggleSection("unstaged")}
                      >
                        {collapsed().unstaged ? <ChevronRight size={13} /> : <ChevronDown size={13} />}
                        <span>{copy.unstagedChanges}</span>
                        <span class="git-section-count">{summary().unstaged.length}</span>
                      </button>
                      <Show when={summary().unstaged.length > 0}>
                        <button
                          type="button"
                          class="git-icon-btn"
                          title={copy.stageAll}
                          aria-label={copy.stageAll}
                          disabled={!!busyOp()}
                          onClick={() => void stagePaths(summary().unstaged.map((f) => f.path))}
                        >
                          <Plus size={13} />
                        </button>
                      </Show>
                    </div>
                    <Show when={!collapsed().unstaged && summary().unstaged.length > 0}>
                      <div class="git-section-list">
                        <For each={summary().unstaged}>
                          {(entry) => <FileRow entry={entry} section="unstaged" />}
                        </For>
                      </div>
                    </Show>
                  </div>

                  {/* Untracked Files */}
                  <Show when={summary().untracked.length > 0}>
                    <div class="git-section">
                      <div class="git-section-header">
                        <button
                          type="button"
                          class="git-section-toggle"
                          aria-expanded={!collapsed().untracked}
                          onClick={() => toggleSection("untracked")}
                        >
                          {collapsed().untracked ? <ChevronRight size={13} /> : <ChevronDown size={13} />}
                          <span>{copy.untracked}</span>
                          <span class="git-section-count">{summary().untracked.length}</span>
                        </button>
                        <button
                          type="button"
                          class="git-icon-btn"
                          title={copy.stageAllUntracked}
                          aria-label={copy.stageAllUntracked}
                          disabled={!!busyOp()}
                          onClick={() => void stagePaths(summary().untracked.map((f) => f.path))}
                        >
                          <Plus size={13} />
                        </button>
                      </div>
                      <Show when={!collapsed().untracked}>
                        <div class="git-section-list">
                          <For each={summary().untracked}>
                            {(entry) => <FileRow entry={entry} section="untracked" />}
                          </For>
                        </div>
                      </Show>
                    </div>
                  </Show>
                </Show>

                {/* Stash Stack */}
                <Show when={stashes().length > 0}>
                  <div class="git-section git-stash-section">
                    <div class="git-section-header">
                      <button
                        type="button"
                        class="git-section-toggle"
                        aria-expanded={!collapsed().stashes}
                        onClick={() => toggleSection("stashes")}
                      >
                        {collapsed().stashes ? <ChevronRight size={13} /> : <ChevronDown size={13} />}
                        <Archive size={12} />
                        <span>{zh.span6}</span>
                        <span class="git-section-count">{stashes().length}</span>
                      </button>
                    </div>
                    <Show when={!collapsed().stashes}>
                      <div class="git-section-list">
                        <For each={stashes()}>
                          {(stash) => (
                            <div class="git-stash-row">
                              <div class="git-stash-main">
                                <div class="git-stash-top">
                                  <span class="git-hash-pill">{stash.index}</span>
                                  <Show when={stash.branch}>
                                    <span class="git-ref-badge tone-branch" title={stash.branch}>
                                      {stash.branch}
                                    </span>
                                  </Show>
                                </div>
                                <div class="git-stash-msg" title={stash.message}>
                                  {stash.message}
                                </div>
                              </div>
                              <div class="git-stash-actions">
                                <button
                                  type="button"
                                  class="git-stash-btn apply"
                                  title={zh.title2(stash.index)}
                                  disabled={!!busyOp()}
                                  onClick={() => void applyStash(stash)}
                                >
                                  <RotateCcw size={11} />
                                  <span>{zh.span7}</span>
                                </button>
                                <button
                                  type="button"
                                  class="git-stash-btn danger"
                                  title={zh.title3(stash.index)}
                                  disabled={!!busyOp()}
                                  onClick={() => void dropStash(stash)}
                                >
                                  <Trash2 size={11} />
                                  <span>{commonText.delete}</span>
                                </button>
                              </div>
                            </div>
                          )}
                        </For>
                      </div>
                    </Show>
                  </div>
                </Show>

                {/* Recent Commits */}
                <div class="git-section git-commits-section">
                  <div class="git-section-header">
                    <button
                      type="button"
                      class="git-section-toggle"
                      aria-expanded={!collapsed().commits}
                      onClick={() => toggleSection("commits")}
                    >
                      {collapsed().commits ? <ChevronRight size={13} /> : <ChevronDown size={13} />}
                      <History size={12} />
                      <span>{zh.span9}</span>
                      <span class="git-section-count">{commits().length}</span>
                    </button>
                  </div>
                  <Show when={!collapsed().commits}>
                    <div class="git-commits-list">
                      <Show
                        when={!loadingCommits() || commits().length > 0}
                        fallback={<div class="git-commits-empty">{zh.gitCommitsEmpty}</div>}
                      >
                        <Show
                          when={commits().length > 0}
                          fallback={
                            <div class="git-commits-empty">
                              {historyUnavailable()
                                ? zh.gitCommitsEmpty2
                                : zh.gitCommitsEmpty3}
                            </div>
                          }
                        >
                          <For each={commits()}>
                            {(commit) => {
                              const isExpanded = () => !!expandedCommits()[commit.hash];
                              const files = () => commitFilesMap()[commit.hash] ?? [];
                              const isLoadingFiles = () => !!loadingCommitFiles()[commit.hash];
                              const filesErr = () => commitFilesError()[commit.hash] ?? "";
                              const visibleRefs = () => commit.refs.slice(0, 4);
                              const hiddenRefCount = () => Math.max(0, commit.refs.length - 4);

                              return (
                                <div class="git-commit-item" classList={{ expanded: isExpanded() }}>
                                  <button
                                    type="button"
                                    class="git-commit-row"
                                    aria-expanded={isExpanded()}
                                    onClick={() => void toggleCommitExpand(commit)}
                                  >
                                    <span class="git-commit-chevron" aria-hidden="true">
                                      {isExpanded() ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
                                    </span>
                                    <div class="git-commit-body">
                                      <div class="git-commit-top">
                                        <span class="git-hash-pill" title={commit.hash}>
                                          {commit.shortHash}
                                        </span>
                                        <Show when={commit.refs.length > 0}>
                                          <div class="git-commit-refs" title={commit.refs.join(", ")}>
                                            <For each={visibleRefs()}>
                                              {(refName) => {
                                                const meta = refBadgeMeta(refName);
                                                return (
                                                  <span class={`git-ref-badge tone-${meta.tone}`}>
                                                    {meta.label}
                                                  </span>
                                                );
                                              }}
                                            </For>
                                            <Show when={hiddenRefCount() > 0}>
                                              <span class="git-ref-badge tone-remote">
                                                +{hiddenRefCount()}
                                              </span>
                                            </Show>
                                          </div>
                                        </Show>
                                      </div>
                                      <div class="git-commit-summary" title={commit.summary}>
                                        {commit.summary || zh.gitCommitSummary}
                                      </div>
                                      <div class="git-commit-meta">
                                        <span class="git-commit-author" title={commit.author}>
                                          {commit.author}
                                        </span>
                                        <span class="git-commit-time">{commit.relativeTime}</span>
                                      </div>
                                    </div>
                                  </button>

                                  <Show when={isExpanded()}>
                                    <div class="git-commit-files">
                                      <Show
                                        when={!isLoadingFiles()}
                                        fallback={<div class="git-commit-files-state">{zh.gitCommitFilesState}</div>}
                                      >
                                        <Show
                                          when={!filesErr()}
                                          fallback={<div class="git-commit-files-state error">{filesErr()}</div>}
                                        >
                                          <Show
                                            when={files().length > 0}
                                            fallback={<div class="git-commit-files-state">{zh.gitCommitFilesState2}</div>}
                                          >
                                            <For each={files()}>
                                              {(file) => {
                                                const parts = splitFilePath(file.path);
                                                const badge = statusBadgeInfo(file.status);
                                                const isSelected = () =>
                                                  selectedCommitFile()?.hash === commit.hash &&
                                                  selectedCommitFile()?.path === file.path;
                                                return (
                                                  <button
                                                    type="button"
                                                    class="git-commit-file-row"
                                                    classList={{ selected: isSelected() }}
                                                    title={file.path}
                                                    onClick={() => void openCommitFileDiff(commit, file)}
                                                  >
                                                    <FileTypeIcon name={parts.name} size={14} />
                                                    <span class="git-file-name">{parts.name}</span>
                                                    <Show when={parts.dir}>
                                                      <span class="git-file-dir">{parts.dir}</span>
                                                    </Show>
                                                    <Show when={file.additions > 0 || file.deletions > 0}>
                                                      <span class="git-file-stats">
                                                        <span class="add">+{file.additions}</span>
                                                        <span class="sep">/</span>
                                                        <span class="del">-{file.deletions}</span>
                                                      </span>
                                                    </Show>
                                                    <span class={`git-status-badge tone-${badge.tone}`}>
                                                      {badge.code}
                                                    </span>
                                                  </button>
                                                );
                                              }}
                                            </For>
                                          </Show>
                                        </Show>
                                      </Show>
                                    </div>
                                  </Show>
                                </div>
                              );
                            }}
                          </For>
                        </Show>
                      </Show>
                    </div>
                  </Show>
                </div>
              </div>

              {/* Built-in inline diff preview drawer when parent doesn't supply onOpenGitDiff */}
              <Show when={inlineDiff()}>
                {(diff) => (
                  <div class="git-inline-diff" aria-label={copy.diffPreview}>
                    <div class="git-inline-diff-header">
                      <div class="git-inline-diff-title" title={diff().path}>
                        <FileTypeIcon name={splitFilePath(diff().path).name} size={14} />
                        <strong>{diff().path}</strong>
                        <span class="git-inline-tag">
                          {diff().tagLabel ?? (diff().staged ? copy.index : copy.worktree)}
                        </span>
                      </div>
                      <div class="git-inline-diff-actions">
                        <span class="git-file-stats">
                          <span class="add">+{diff().additions}</span>
                          <span class="sep">/</span>
                          <span class="del">-{diff().deletions}</span>
                        </span>
                        <button
                          type="button"
                          class="git-icon-btn"
                          title={copy.closeDiff}
                          aria-label={copy.closeDiff}
                          onClick={() => setInlineDiff(null)}
                        >
                          <X size={13} />
                        </button>
                      </div>
                    </div>
                    <div class="git-inline-diff-body">
                      <For each={inlineDiffLines()}>
                        {(line) => (
                          <div class={`git-diff-line kind-${line.kind}`}>
                            <span class="ln">{line.oldLine ?? ""}</span>
                            <span class="ln">{line.newLine ?? ""}</span>
                            <span class="sign">
                              {line.kind === "added" ? "+" : line.kind === "removed" ? "-" : " "}
                            </span>
                            <code>{line.text.replace(/\r?\n$/, "")}</code>
                          </div>
                        )}
                      </For>
                    </div>
                  </div>
                )}
              </Show>
            </Show>
          )}
        </Show>
      </Show>
    </section>
  );
}
