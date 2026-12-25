import {
  Cpu,
  Download,
  FolderInput,
  RefreshCw,
  SlidersHorizontal,
} from "lucide-solid";
import { Show, createMemo, createSignal, onCleanup } from "solid-js";
import { Channel, invoke } from "../lib/backend";
import { buildUnifiedLsVersions, formatLsVersion } from "../lib/lsVersionView";
import {
  formatBytes,
  type LsInstallProgress,
  type LsReleaseItem,
  type LsStatus,
  type OfficialLsCandidate,
} from "../types";
import { Badge, Button, ICON_SIZE } from "./ui";
import "./LocalLsSetupCard.css";

export type LocalLsSetupCardProps = {
  hostAlias: string;
  hostLabel: string;
  status: LsStatus | null;
  loading?: boolean;
  error?: string | null;
  onRefreshStatus: () => void | Promise<void>;
  onReadyAndConnect: () => void | Promise<void>;
  onOpenSettings: () => void;
  runWithHostKeyRetry?: <T>(action: () => Promise<T>) => Promise<T>;
};

type SetupBusyKind = "import" | "install" | "refresh" | null;

function installStageLabel(stage: LsInstallProgress["stage"]): string {
  switch (stage) {
    case "probing":
      return "正在检查环境";
    case "downloading":
      return "正在下载内核";
    case "extracting":
      return "正在解压文件";
    case "verifying":
      return "正在校验完整性";
    case "activating":
      return "正在启用内核";
    case "done":
      return "准备完成";
  }
}

function resolveImportedTargetVersion(
  updated: LsStatus,
  cand: OfficialLsCandidate,
  prevVersions: ReadonlySet<string>,
): string | null {
  if (
    cand.matchedVersion &&
    updated.installed.some((item) => item.version === cand.matchedVersion)
  ) {
    return cand.matchedVersion;
  }
  const newlyImported = updated.installed.find(
    (item) => item.source === "imported" && !prevVersions.has(item.version),
  );
  if (newlyImported) return newlyImported.version;
  const bySize = updated.installed.find(
    (item) => item.source === "imported" && item.sizeBytes === cand.sizeBytes,
  );
  if (bySize) return bySize.version;
  const anyImported = updated.installed.find((item) => item.source === "imported");
  if (anyImported) return anyImported.version;
  return cand.matchedVersion ?? updated.activeVersion ?? null;
}

export function LocalLsSetupCard(props: LocalLsSetupCardProps) {
  const [busyKind, setBusyKind] = createSignal<SetupBusyKind>(null);
  const [progress, setProgress] = createSignal<LsInstallProgress | null>(null);
  const [actionError, setActionError] = createSignal<string | null>(null);

  let disposed = false;
  onCleanup(() => {
    disposed = true;
  });

  const view = createMemo(() => buildUnifiedLsVersions(props.status ?? undefined, []));
  const officialCandidate = createMemo<OfficialLsCandidate | null>(() => {
    const list = props.status?.officialCandidates ?? [];
    if (list.length === 0) return null;
    return list.find((c) => !c.alreadyImported) ?? list[0];
  });
  const recommendedRelease = () => view().recommendedRelease;
  const isSupported = () => Boolean(props.status?.supported);
  const isBusy = () => busyKind() !== null || Boolean(props.loading);
  const displayError = () => actionError() ?? props.error ?? null;

  function runWithRetry<T>(action: () => Promise<T>): Promise<T> {
    return props.runWithHostKeyRetry ? props.runWithHostKeyRetry(action) : action();
  }

  async function handleRefresh() {
    if (isBusy()) return;
    setActionError(null);
    setBusyKind("refresh");
    try {
      await props.onRefreshStatus();
    } catch (err) {
      if (!disposed) setActionError(String(err));
    } finally {
      if (!disposed) setBusyKind(null);
    }
  }

  async function handleImportOfficial(cand: OfficialLsCandidate) {
    if (isBusy()) return;
    setActionError(null);
    setProgress(null);
    setBusyKind("import");
    const prevVersions = new Set((props.status?.installed ?? []).map((i) => i.version));
    try {
      const updated = await runWithRetry(() =>
        invoke<LsStatus>("ls_import_official", {
          host: props.hostAlias,
          candidatePath: cand.path,
          version: cand.matchedVersion ?? null,
        }),
      );
      const targetVersion = resolveImportedTargetVersion(updated, cand, prevVersions);
      if (
        targetVersion &&
        (updated.activeVersion !== targetVersion || Boolean(updated.customPath))
      ) {
        await runWithRetry(() =>
          invoke<LsStatus>("ls_activate", {
            host: props.hostAlias,
            version: targetVersion,
          }),
        );
      }
      await props.onReadyAndConnect();
    } catch (err) {
      if (!disposed) {
        setActionError(`复制官方内核失败：${err instanceof Error ? err.message : String(err)}`);
      }
    } finally {
      if (!disposed) setBusyKind(null);
    }
  }

  async function handleInstallRelease(release: LsReleaseItem) {
    if (isBusy()) return;
    setActionError(null);
    setBusyKind("install");
    setProgress({
      stage: "probing",
      version: release.version,
      downloadedBytes: 0,
      totalBytes: null,
      percent: null,
      message: "正在准备下载环境…",
    });
    try {
      const updated = await runWithRetry(async () => {
        const onProgress = new Channel<LsInstallProgress>();
        onProgress.onmessage = (event) => {
          if (!disposed) setProgress(event);
        };
        return invoke<LsStatus>("ls_install", {
          host: props.hostAlias,
          version: release.version,
          executionId: release.executionId || null,
          onProgress,
        });
      });

      if (updated.activeVersion !== release.version || Boolean(updated.customPath)) {
        if (!disposed) {
          setProgress((prev) => ({
            stage: "activating",
            version: release.version,
            downloadedBytes: prev?.downloadedBytes ?? 0,
            totalBytes: prev?.totalBytes ?? null,
            percent: 100,
            message: `正在启用 ${formatLsVersion(release.version)}…`,
          }));
        }
        await runWithRetry(() =>
          invoke<LsStatus>("ls_activate", {
            host: props.hostAlias,
            version: release.version,
          }),
        );
      }

      if (!disposed) {
        setProgress((prev) => ({
          stage: "done",
          version: release.version,
          downloadedBytes: prev?.downloadedBytes ?? 0,
          totalBytes: prev?.totalBytes ?? null,
          percent: 100,
          message: "内核已就绪，正在启动工作区…",
        }));
      }
      await props.onReadyAndConnect();
    } catch (err) {
      if (!disposed) {
        setActionError(`下载内核失败：${err instanceof Error ? err.message : String(err)}`);
        setProgress(null);
      }
    } finally {
      if (!disposed) setBusyKind(null);
    }
  }

  return (
    <section class="lsc-card" aria-label="准备本机内核">
      <div class="lsc-header">
        <div class="lsc-icon-box" aria-hidden="true">
          <Cpu size={ICON_SIZE.lg} />
        </div>
        <div class="lsc-heading">
          <div class="lsc-title-row">
            <h2 class="lsc-title">首次使用前，先准备本机内核</h2>
            <Show when={props.hostLabel}>
              <Badge tone="muted">{props.hostLabel}</Badge>
            </Show>
          </div>
          <p class="lsc-subtitle">
            AntiCode 需要独立运行语言服务内核来驱动工作区。你可以免下载复用电脑里的官方内核，或直接在线下载实测版本。
          </p>
        </div>
      </div>

      {/* Initial status detection */}
      <Show when={props.loading && !props.status}>
        <div class="lsc-loading" role="status" aria-live="polite">
          <RefreshCw size={ICON_SIZE.sm} class="lsc-spin" />
          <span>正在检测本机内核环境…</span>
        </div>
      </Show>

      {/* Main actionable body once status is loaded */}
      <Show when={props.status}>
        {(st) => (
          <div class="lsc-body">
            {/* Case 1: Official candidate detected */}
            <Show
              when={officialCandidate()}
              fallback={
                /* Case 2: No official candidate, online download supported */
                <Show
                  when={isSupported() && recommendedRelease()}
                  fallback={
                    /* Case 3: Neither official candidate nor online download available */
                    <div class="lsc-fallback-box">
                      <p class="lsc-fallback-note">
                        {st().unsupportedReason ||
                          "当前环境暂不支持在线下载，且未检测到已安装的官方 Antigravity。请先安装官方 Antigravity 后点击「重新检测」，或前往设置手动配置自定义内核路径。"}
                      </p>
                      <div class="lsc-secondary-row">
                        <Button
                          variant="primary"
                          size="lg"
                          loading={busyKind() === "refresh"}
                          disabled={isBusy()}
                          onClick={() => void handleRefresh()}
                        >
                          <RefreshCw size={ICON_SIZE.sm} />
                          重新检测
                        </Button>
                        <Button
                          variant="secondary"
                          size="lg"
                          disabled={isBusy()}
                          onClick={props.onOpenSettings}
                        >
                          <SlidersHorizontal size={ICON_SIZE.sm} />
                          前往设置配置自定义路径
                        </Button>
                      </div>
                    </div>
                  }
                >
                  {(rec) => (
                    <div class="lsc-action-group">
                      <div class="lsc-primary-block">
                        <Button
                          variant="primary"
                          size="lg"
                          block
                          loading={busyKind() === "install"}
                          disabled={isBusy()}
                          onClick={() => void handleInstallRelease(rec())}
                        >
                          <Download size={ICON_SIZE.md} />
                          {busyKind() === "install"
                            ? `正在准备 ${formatLsVersion(rec().version)}…`
                            : `一键下载 ${formatLsVersion(rec().version)} 并启动（推荐）`}
                        </Button>
                        <p class="lsc-primary-hint">
                          自动下载并启用已实测兼容版本，完成后立即进入工作区。
                        </p>
                      </div>

                      <div class="lsc-secondary-row">
                        <Button
                          variant="secondary"
                          size="md"
                          disabled={isBusy()}
                          onClick={props.onOpenSettings}
                        >
                          <SlidersHorizontal size={ICON_SIZE.sm} />
                          前往设置自选版本
                        </Button>
                        <Button
                          variant="ghost"
                          size="md"
                          loading={busyKind() === "refresh"}
                          disabled={isBusy()}
                          onClick={() => void handleRefresh()}
                        >
                          <RefreshCw size={ICON_SIZE.sm} />
                          重新检测
                        </Button>
                      </div>
                    </div>
                  )}
                </Show>
              }
            >
              {(cand) => (
                <div class="lsc-action-group">
                  <div class="lsc-candidate-summary">
                    <span class="lsc-candidate-label">已检测到官方内核</span>
                    <strong class="lsc-candidate-name">{cand().label}</strong>
                    <Show when={cand().matchedVersion}>
                      {(ver) => <Badge tone="accent">{formatLsVersion(ver())}</Badge>}
                    </Show>
                    <span class="lsc-candidate-size">{formatBytes(cand().sizeBytes)}</span>
                  </div>

                  <div class="lsc-primary-block">
                    <Button
                      variant="primary"
                      size="lg"
                      block
                      loading={busyKind() === "import"}
                      disabled={isBusy()}
                      onClick={() => void handleImportOfficial(cand())}
                    >
                      <FolderInput size={ICON_SIZE.md} />
                      {busyKind() === "import"
                        ? "正在复制官方内核并启动…"
                        : "复制本机官方内核并启动（推荐 · 免下载）"}
                    </Button>
                    <p class="lsc-primary-hint">
                      仅只读复制独立副本，不影响原官方客户端，后续可随时在设置中切换版本
                    </p>
                  </div>

                  <div class="lsc-secondary-row">
                    <Show when={isSupported() && recommendedRelease()}>
                      {(rec) => (
                        <Button
                          variant="secondary"
                          size="md"
                          loading={busyKind() === "install"}
                          disabled={isBusy()}
                          onClick={() => void handleInstallRelease(rec())}
                        >
                          <Download size={ICON_SIZE.sm} />
                          {busyKind() === "install"
                            ? `正在下载 ${formatLsVersion(rec().version)}…`
                            : `在线下载 ${formatLsVersion(rec().version)} 并启动`}
                        </Button>
                      )}
                    </Show>
                    <Button
                      variant="ghost"
                      size="md"
                      disabled={isBusy()}
                      onClick={props.onOpenSettings}
                    >
                      <SlidersHorizontal size={ICON_SIZE.sm} />
                      前往设置自选版本
                    </Button>
                  </div>
                </div>
              )}
            </Show>
          </div>
        )}
      </Show>

      {/* Fallback when initial status failed to load */}
      <Show when={!props.status && !props.loading}>
        <div class="lsc-secondary-row">
          <Button
            variant="primary"
            size="md"
            loading={busyKind() === "refresh"}
            disabled={isBusy()}
            onClick={() => void handleRefresh()}
          >
            <RefreshCw size={ICON_SIZE.sm} />
            重新检测本机内核
          </Button>
          <Button variant="secondary" size="md" onClick={props.onOpenSettings}>
            <SlidersHorizontal size={ICON_SIZE.sm} />
            前往设置自选版本
          </Button>
        </div>
      </Show>

      {/* Live download / activation progress */}
      <Show when={progress()}>
        {(p) => (
          <div class="lsc-progress" role="status" aria-live="polite">
            <div class="lsc-progress-head">
              <strong class="lsc-progress-stage">
                {installStageLabel(p().stage)} {formatLsVersion(p().version)}
              </strong>
              <span class="lsc-progress-metrics">
                <Show when={p().downloadedBytes > 0 || p().totalBytes}>
                  {formatBytes(p().downloadedBytes)}
                  <Show when={p().totalBytes}>
                    {(total) => ` / ${formatBytes(total())}`}
                  </Show>
                </Show>
                <Show when={p().percent != null}>
                  {` ${Math.round(p().percent!)}%`}
                </Show>
              </span>
            </div>
            <div class="ag-progress-track">
              <div
                class="ag-progress-fill"
                classList={{
                  indeterminate: p().percent == null && p().stage !== "done",
                }}
                style={{
                  width:
                    p().stage === "done"
                      ? "100%"
                      : p().percent != null
                        ? `${Math.min(100, Math.max(2, p().percent!))}%`
                        : undefined,
                }}
              />
            </div>
            <Show when={p().message}>
              {(msg) => <span class="lsc-progress-msg">{msg()}</span>}
            </Show>
          </div>
        )}
      </Show>

      {/* Gentle inline feedback when an action fails */}
      <Show when={displayError()}>
        {(errMsg) => (
          <div class="lsc-error-note" role="status">
            <span>{errMsg()}</span>
          </div>
        )}
      </Show>
    </section>
  );
}
