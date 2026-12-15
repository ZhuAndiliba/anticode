import { invoke } from "@tauri-apps/api/core";
import {
  ArrowDown,
  ArrowUp,
  Check,
  ChevronDown,
  ChevronRight,
  ExternalLink,
  GitBranch,
  GitCommitHorizontal,
  Minus,
  Plus,
  RefreshCw,
  Sparkles,
  Trash2,
  Undo2,
  X,
} from "lucide-solid";
import { For, Show, createEffect, createMemo, createSignal, onCleanup, type JSX } from "solid-js";
import { askConfirm } from "./ConfirmDialog";
import { unifiedLines } from "./DiffReview";
import { FileTypeIcon } from "./FileTypeIcon";
import "./GitPanel.css";

export type GitFileEntry = {
  path: string;
  status: string;
  additions: number;
  deletions: number;
};

export type GitStatusSummary = {
  isRepo: boolean;
  branch: string;
  ahead: number;
  behind: number;
  additions: number;
  deletions: number;
  staged: GitFileEntry[];
  unstaged: GitFileEntry[];
  untracked: GitFileEntry[];
};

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

export type GitPanelProps = {
  host: string;
  project: string;
  visible?: boolean;
  connected?: boolean;
  onOpenGitDiff?: (diff: GitFileDiff & { staged: boolean }) => void;
  onOpenFile?: (path: string) => void;
  onDraftCommitMessage?: (diffSummary: string) => Promise<string> | string;
};

type SectionKey = "staged" | "unstaged" | "untracked";

function splitFilePath(raw: string): { name: string; dir: string } {
  const norm = raw.replace(/\\/g, "/");
  const slash = norm.lastIndexOf("/");
  if (slash < 0) return { name: norm, dir: "" };
  return { name: norm.slice(slash + 1), dir: norm.slice(0, slash) };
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
    return `${prefix}: 更新 ${names[0]}`;
  }
  const suffix = target.length > 3 ? ` 等 ${target.length} 个文件` : "";
  return `${prefix}: 更新 ${names.join("、")}${suffix}`;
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
    `分支: ${status.branch || "(detached)"}`,
    formatList("暂存更改", status.staged),
    formatList("未暂存更改", status.unstaged),
    formatList("未跟踪文件", status.untracked),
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
  const [drafting, setDrafting] = createSignal(false);

  const [collapsed, setCollapsed] = createSignal<Record<SectionKey, boolean>>({
    staged: false,
    unstaged: false,
    untracked: false,
  });

  const [busyOp, setBusyOp] = createSignal<"" | "refresh" | "pull" | "push" | "commit" | "checkout" | "stage">("");
  const [error, setError] = createSignal("");
  const [notice, setNotice] = createSignal("");

  const [selectedFile, setSelectedFile] = createSignal<{ path: string; staged: boolean } | null>(null);
  const [inlineDiff, setInlineDiff] = createSignal<(GitFileDiff & { staged: boolean }) | null>(null);
  const [loadingDiff, setLoadingDiff] = createSignal(false);

  let statusSeq = 0;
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
    if (!props.host || !props.project || !isConnected()) return;
    const token = ++statusSeq;
    if (!silent) setBusyOp("refresh");
    setError("");
    try {
      const summary = await invoke<GitStatusSummary>("git_status", {
        host: props.host,
        project: props.project,
      });
      if (token !== statusSeq) return;
      setStatus(summary);
    } catch (err) {
      if (token !== statusSeq) return;
      setError(`读取 Git 状态失败：${String(err)}`);
    } finally {
      if (token === statusSeq && !silent) setBusyOp("");
    }
  }

  // Refresh whenever panel becomes visible or project changes
  createEffect(() => {
    const visible = isVisible();
    const connected = isConnected();
    const host = props.host;
    const project = props.project;
    if (!visible || !connected || !host || !project) return;
    setInlineDiff(null);
    setSelectedFile(null);
    setBranchMenuOpen(false);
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
        project: props.project,
      });
      setBranches(Array.isArray(list) ? list : []);
    } catch (err) {
      setError(`读取分支列表失败：${String(err)}`);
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
        project: props.project,
        branch: trimmed,
        create,
      });
      setBranchMenuOpen(false);
      setNewBranchName("");
      flashNotice(create ? `已创建并切换到分支 ${trimmed}` : `已切换到分支 ${trimmed}`);
      await refreshStatus(true);
    } catch (err) {
      setError(`${create ? "创建分支" : "切换分支"}失败：${String(err)}`);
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
        project: props.project,
      });
      flashNotice(kind === "pull" ? "拉取完成" : "推送完成");
      await refreshStatus(true);
    } catch (err) {
      setError(`${kind === "pull" ? "拉取" : "推送"}失败：${String(err)}`);
    } finally {
      setBusyOp("");
    }
  }

  async function stagePaths(paths: string[]) {
    if (!paths.length || busyOp()) return;
    setBusyOp("stage");
    setError("");
    try {
      await invoke("git_stage", { host: props.host, project: props.project, paths });
      await refreshStatus(true);
    } catch (err) {
      setError(`暂存失败：${String(err)}`);
    } finally {
      setBusyOp("");
    }
  }

  async function unstagePaths(paths: string[]) {
    if (!paths.length || busyOp()) return;
    setBusyOp("stage");
    setError("");
    try {
      await invoke("git_unstage", { host: props.host, project: props.project, paths });
      await refreshStatus(true);
    } catch (err) {
      setError(`取消暂存失败：${String(err)}`);
    } finally {
      setBusyOp("");
    }
  }

  async function discardFile(entry: GitFileEntry, untracked: boolean) {
    if (busyOp()) return;
    const confirmed = await askConfirm({
      title: untracked ? "删除未跟踪文件" : "放弃文件更改",
      message: untracked
        ? `确定永久删除未跟踪文件「${entry.path}」吗？此操作无法恢复。`
        : `确定放弃「${entry.path}」的工作区修改并恢复到 HEAD 状态吗？`,
      confirmLabel: untracked ? "确认删除" : "放弃更改",
      tone: "danger",
    });
    if (!confirmed) return;

    setBusyOp("stage");
    setError("");
    try {
      await invoke("git_discard_file", {
        host: props.host,
        project: props.project,
        path: entry.path,
      });
      if (inlineDiff()?.path === entry.path) setInlineDiff(null);
      flashNotice(untracked ? `已删除 ${entry.path}` : `已恢复 ${entry.path}`);
      await refreshStatus(true);
    } catch (err) {
      setError(`放弃更改失败：${String(err)}`);
    } finally {
      setBusyOp("");
    }
  }

  async function draftCommit() {
    const currentStatus = status();
    if (!currentStatus || drafting()) return;
    const total = currentStatus.staged.length + currentStatus.unstaged.length + currentStatus.untracked.length;
    if (total === 0) {
      flashNotice("当前没有可生成说明的更改");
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
      setError(`生成提交说明失败：${String(err)}`);
    } finally {
      setDrafting(false);
    }
  }

  async function submitCommit() {
    const msg = commitMessage().trim();
    const currentStatus = status();
    if (!msg || !currentStatus || busyOp()) return;
    if (currentStatus.staged.length === 0) {
      setError("请先将需要提交的文件加入「暂存更改」后再提交");
      return;
    }

    setBusyOp("commit");
    setError("");
    try {
      const res = await invoke<GitCommitResult>("git_commit", {
        host: props.host,
        project: props.project,
        message: msg,
      });
      setCommitMessage("");
      setInlineDiff(null);
      const shortHash = res?.hash ? res.hash.slice(0, 7) : "";
      flashNotice(shortHash ? `提交成功 (${shortHash})` : "提交成功");
      await refreshStatus(true);
    } catch (err) {
      setError(`提交失败：${String(err)}`);
    } finally {
      setBusyOp("");
    }
  }

  async function openDiff(entry: GitFileEntry, staged: boolean) {
    setSelectedFile({ path: entry.path, staged });
    setLoadingDiff(true);
    setError("");
    try {
      const diff = await invoke<GitFileDiff>("git_file_diff", {
        host: props.host,
        project: props.project,
        path: entry.path,
        staged,
      });
      const enriched = { ...diff, staged };
      if (props.onOpenGitDiff) {
        props.onOpenGitDiff(enriched);
      } else {
        setInlineDiff(enriched);
      }
    } catch (err) {
      setError(`无法加载文件差异：${String(err)}`);
    } finally {
      setLoadingDiff(false);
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
              title="在编辑器中打开"
              aria-label={`打开 ${parts.name}`}
              onClick={(e) => {
                e.stopPropagation();
                props.onOpenFile?.(rowProps.entry.path);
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
                  title="暂存此文件"
                  aria-label={`暂存 ${parts.name}`}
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
                  title={isUntracked ? "删除未跟踪文件" : "放弃此文件更改"}
                  aria-label={isUntracked ? `删除 ${parts.name}` : `放弃 ${parts.name} 的更改`}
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
              title="取消暂存"
              aria-label={`取消暂存 ${parts.name}`}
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
      aria-label="Git 源代码管理"
      aria-busy={!!busyOp() || loadingDiff()}
    >
      <header class="git-header">
        <div class="git-branch-wrap">
          <button
            type="button"
            class="git-branch-btn"
            disabled={!isConnected() || !status()?.isRepo}
            aria-expanded={branchMenuOpen()}
            title="切换或新建分支"
            onClick={() => void openBranchDropdown()}
          >
            <GitBranch size={14} />
            <span class="git-branch-name">{status()?.branch || "Git"}</span>
            <ChevronDown size={13} />
          </button>

          <Show when={status()?.isRepo && ((status()?.ahead ?? 0) > 0 || (status()?.behind ?? 0) > 0)}>
            <div class="git-ahead-behind">
              <Show when={(status()?.ahead ?? 0) > 0}>
                <span class="git-sync-pill ahead" title={`领先远端 ${status()!.ahead} 个提交`}>
                  <ArrowUp size={11} />
                  {status()!.ahead}
                </span>
              </Show>
              <Show when={(status()?.behind ?? 0) > 0}>
                <span class="git-sync-pill behind" title={`落后远端 ${status()!.behind} 个提交`}>
                  <ArrowDown size={11} />
                  {status()!.behind}
                </span>
              </Show>
            </div>
          </Show>

          <Show when={branchMenuOpen()}>
            <div class="git-branch-popover" role="dialog" aria-label="分支管理">
              <input
                type="search"
                class="git-branch-filter"
                placeholder="筛选分支…"
                value={branchFilter()}
                onInput={(e) => setBranchFilter(e.currentTarget.value)}
              />
              <div class="git-branch-list">
                <Show
                  when={!loadingBranches()}
                  fallback={<div class="git-branch-empty">正在读取分支…</div>}
                >
                  <Show
                    when={filteredBranches().length > 0}
                    fallback={<div class="git-branch-empty">没有匹配的分支</div>}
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
                  placeholder="新建分支名…"
                  value={newBranchName()}
                  onInput={(e) => setNewBranchName(e.currentTarget.value)}
                />
                <button
                  type="submit"
                  class="git-branch-create-btn"
                  disabled={!newBranchName().trim() || !!busyOp()}
                >
                  创建
                </button>
              </form>
            </div>
          </Show>
        </div>

        <div class="git-header-actions">
          <button
            type="button"
            class="git-icon-btn"
            title="拉取 (Pull)"
            aria-label="拉取"
            disabled={!isConnected() || !status()?.isRepo || !!busyOp()}
            onClick={() => void runSync("pull")}
          >
            <ArrowDown size={14} />
          </button>
          <button
            type="button"
            class="git-icon-btn"
            title="推送 (Push)"
            aria-label="推送"
            disabled={!isConnected() || !status()?.isRepo || !!busyOp()}
            onClick={() => void runSync("push")}
          >
            <ArrowUp size={14} />
          </button>
          <button
            type="button"
            class="git-icon-btn"
            title="刷新 Git 状态"
            aria-label="刷新 Git 状态"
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
          <button type="button" class="git-icon-btn" aria-label="关闭错误" onClick={() => setError("")}>
            <X size={13} />
          </button>
        </div>
      </Show>

      <Show when={notice()}>
        <div class="git-banner success" role="status">
          <span>{notice()}</span>
          <button type="button" class="git-icon-btn" aria-label="关闭提示" onClick={() => setNotice("")}>
            <X size={13} />
          </button>
        </div>
      </Show>

      <Show
        when={isConnected()}
        fallback={<div class="git-empty">请先连接客户端并选择项目以查看 Git 状态</div>}
      >
        <Show
          when={status()}
          fallback={<div class="git-empty">正在读取 Git 仓库状态…</div>}
        >
          {(summary) => (
            <Show
              when={summary().isRepo}
              fallback={
                <div class="git-empty">
                  <div class="git-empty-icon">
                    <GitBranch size={20} />
                  </div>
                  <strong>当前目录不是 Git 仓库</strong>
                  <span>选择包含 .git 目录的项目后可在此管理分支与提交。</span>
                </div>
              }
            >
              <div class="git-commit-box">
                <textarea
                  class="git-commit-input"
                  rows={3}
                  placeholder="输入提交说明（Ctrl+Enter 快速提交）"
                  aria-label="提交说明"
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
                    title="根据当前变更生成提交说明"
                    disabled={drafting() || totalChangedCount() === 0}
                    onClick={() => void draftCommit()}
                  >
                    <Sparkles size={13} classList={{ spin: drafting() }} />
                    <span>{drafting() ? "生成中…" : "AI 生成提交说明"}</span>
                  </button>
                  <button
                    type="button"
                    class="primary git-commit-btn"
                    disabled={!commitMessage().trim() || summary().staged.length === 0 || !!busyOp()}
                    title={summary().staged.length === 0 ? "请先暂存至少一个文件" : "提交暂存更改"}
                    onClick={() => void submitCommit()}
                  >
                    <GitCommitHorizontal size={14} />
                    <span>{busyOp() === "commit" ? "提交中…" : "提交"}</span>
                  </button>
                </div>
              </div>

              <div class="git-sections">
                <Show
                  when={totalChangedCount() > 0}
                  fallback={
                    <div class="git-clean-state">
                      <Check size={16} />
                      <span>工作区干净，没有待提交的更改</span>
                    </div>
                  }
                >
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
                        <span>暂存更改</span>
                        <span class="git-section-count">{summary().staged.length}</span>
                      </button>
                      <Show when={summary().staged.length > 0}>
                        <button
                          type="button"
                          class="git-icon-btn"
                          title="全部取消暂存"
                          aria-label="全部取消暂存"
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
                        <span>未暂存更改</span>
                        <span class="git-section-count">{summary().unstaged.length}</span>
                      </button>
                      <Show when={summary().unstaged.length > 0}>
                        <button
                          type="button"
                          class="git-icon-btn"
                          title="暂存全部更改"
                          aria-label="暂存全部更改"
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
                          <span>未跟踪</span>
                          <span class="git-section-count">{summary().untracked.length}</span>
                        </button>
                        <button
                          type="button"
                          class="git-icon-btn"
                          title="暂存全部未跟踪文件"
                          aria-label="暂存全部未跟踪文件"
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
              </div>

              {/* Built-in inline diff preview drawer when parent doesn't supply onOpenGitDiff */}
              <Show when={inlineDiff()}>
                {(diff) => (
                  <div class="git-inline-diff" aria-label="文件差异预览">
                    <div class="git-inline-diff-header">
                      <div class="git-inline-diff-title" title={diff().path}>
                        <FileTypeIcon name={splitFilePath(diff().path).name} size={14} />
                        <strong>{diff().path}</strong>
                        <span class="git-inline-tag">{diff().staged ? "暂存区" : "工作区"}</span>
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
                          title="关闭差异预览"
                          aria-label="关闭差异预览"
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
