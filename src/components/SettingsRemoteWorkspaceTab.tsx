import { listen } from "@tauri-apps/api/event";
import {
  AlertTriangle,
  Check,
  Copy,
  Globe,
  KeyRound,
  Link2,
  Monitor,
  PlugZap,
  RefreshCw,
  ShieldCheck,
  Trash2,
  Unplug,
} from "lucide-solid";
import { For, Show, createMemo, createSignal, onCleanup, onMount } from "solid-js";
import { localInvoke, setRemoteWorkspaceSession } from "../lib/backend";
import { copyText } from "../lib/clipboard";
import type {
  ConnectedRemoteClientView,
  RemoteHostConfig,
  RemoteWorkspaceStatus,
  SavedRemoteProfileView,
  TrustedRemoteClientDevice,
} from "../types";
import { askConfirm } from "./ConfirmDialog";
import { CustomSelect, type SelectOption } from "./CustomSelect";
import { ICON_SIZE, IconButton } from "./ui";
import "./SettingsMobileLinkTab.css";
import "./SettingsRemoteWorkspaceTab.css";

const BIND_HOST_OPTIONS: readonly SelectOption[] = [
  { value: "0.0.0.0", label: "0.0.0.0（允许局域网与公网端口转发连入）" },
  { value: "127.0.0.1", label: "127.0.0.1（仅限本机 / SSH 隧道 / 反向代理）" },
];

export type SettingsRemoteWorkspaceTabProps = {
  searchQuery?: string;
  onRemoteConnectionChanged?: (connected: boolean) => void;
  onBackToWorkspace?: () => void;
};

type ConnectTab = "manual" | "invite";

function formatRelative(ms?: number | null): string {
  if (!ms || !Number.isFinite(ms)) return "未知";
  const sec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  if (sec < 60) return "刚刚";
  if (sec < 3600) return `${Math.floor(sec / 60)} 分钟前`;
  if (sec < 86400) return `${Math.floor(sec / 3600)} 小时前`;
  return new Date(ms).toLocaleDateString("zh-CN");
}

export function SettingsRemoteWorkspaceTab(props: SettingsRemoteWorkspaceTabProps) {
  const [status, setStatus] = createSignal<RemoteWorkspaceStatus | null>(null);
  const [loading, setLoading] = createSignal(true);
  const [busy, setBusy] = createSignal<string | null>(null);
  const [errorMsg, setErrorMsg] = createSignal<string | null>(null);
  const [copiedKey, setCopiedKey] = createSignal<string | null>(null);
  const [nowMs, setNowMs] = createSignal(Date.now());

  // Company client connection inputs
  const [connectTab, setConnectTab] = createSignal<ConnectTab>("manual");
  const [addrInput, setAddrInput] = createSignal("");
  const [pairCodeInput, setPairCodeInput] = createSignal("");
  const [fpInput, setFpInput] = createSignal("");
  const [inviteInput, setInviteInput] = createSignal("");

  // Home host config drafts
  const [hostNameDraft, setHostNameDraft] = createSignal("");
  const [portDraft, setPortDraft] = createSignal("47600");
  const [bindHostDraft, setBindHostDraft] = createSignal("0.0.0.0");
  const [publicAddrDraft, setPublicAddrDraft] = createSignal("");
  const [allowSnapshotDraft, setAllowSnapshotDraft] = createSignal(true);
  const [hostFormDirty, setHostFormDirty] = createSignal(false);

  function syncDrafts(next: RemoteWorkspaceStatus, force = false) {
    if (!force && hostFormDirty()) return;
    setHostNameDraft(next.hostConfig.hostName || next.hostName || "");
    setPortDraft(String(next.hostConfig.port || 47600));
    setBindHostDraft(next.hostConfig.bindHost || "0.0.0.0");
    setPublicAddrDraft(next.hostConfig.publicAddress || "");
    setAllowSnapshotDraft(next.hostConfig.allowSnapshotHandoff !== false);
    setHostFormDirty(false);
  }

  async function refresh(forceDrafts = false) {
    try {
      const next = await localInvoke<RemoteWorkspaceStatus>("remote_workspace_status");
      setStatus(next);
      setRemoteWorkspaceSession(next.clientSession ?? null);
      syncDrafts(next, forceDrafts);
      setErrorMsg(null);
    } catch (err) {
      setErrorMsg(String(err));
    } finally {
      setLoading(false);
    }
  }

  onMount(() => {
    void refresh(true);
    let unlisten: (() => void) | undefined;
    void listen("remote-workspace-status-changed", () => {
      void refresh(false);
    }).then((fn) => {
      unlisten = fn;
    });
    const timer = window.setInterval(() => setNowMs(Date.now()), 1000);
    onCleanup(() => {
      unlisten?.();
      window.clearInterval(timer);
    });
  });

  const inviteRemainingSec = createMemo(() => {
    const exp = status()?.activeInvite?.expiresAtMs;
    if (!exp) return 0;
    return Math.max(0, Math.floor((exp - nowMs()) / 1000));
  });

  const connectedById = createMemo(() => {
    const map = new Map<string, ConnectedRemoteClientView>();
    for (const c of status()?.connectedClients ?? []) {
      map.set(c.id, c);
    }
    return map;
  });

  function formatCountdown(sec: number): string {
    const m = Math.floor(sec / 60);
    const s = sec % 60;
    return `${m}:${String(s).padStart(2, "0")}`;
  }

  async function runAction(
    key: string,
    fn: () => Promise<RemoteWorkspaceStatus>,
    opts?: { resetDraft?: boolean; notifyConnection?: boolean },
  ) {
    setBusy(key);
    setErrorMsg(null);
    try {
      const next = await fn();
      setStatus(next);
      setRemoteWorkspaceSession(next.clientSession ?? null);
      syncDrafts(next, opts?.resetDraft ?? false);
      if (opts?.notifyConnection) {
        props.onRemoteConnectionChanged?.(Boolean(next.clientSession?.connected));
      }
    } catch (err) {
      setErrorMsg(String(err));
    } finally {
      setBusy(null);
    }
  }

  async function handleCopy(key: string, text: string) {
    await copyText(text);
    setCopiedKey(key);
    window.setTimeout(() => {
      if (copiedKey() === key) setCopiedKey(null);
    }, 1800);
  }

  async function handleConnectManual() {
    if (!addrInput().trim()) {
      setErrorMsg("请输入家里 AntiCode 的 IP:端口 地址（例如 203.0.113.10:47600）。");
      return;
    }
    if (!pairCodeInput().trim()) {
      setErrorMsg("请输入家里端生成的 8 位一次性配对码。");
      return;
    }
    await runAction(
      "connect",
      () =>
        localInvoke<RemoteWorkspaceStatus>("remote_workspace_connect", {
          input: {
            address: addrInput().trim(),
            pairCode: pairCodeInput().trim(),
            fingerprint: fpInput().trim() || undefined,
          },
        }),
      { notifyConnection: true },
    );
    if (!errorMsg()) {
      setPairCodeInput("");
    }
  }

  async function handleConnectInvite() {
    if (!inviteInput().trim()) {
      setErrorMsg("请粘贴家里 AntiCode 生成的 anticode://connect?d=... 连接码。");
      return;
    }
    await runAction(
      "connect",
      () =>
        localInvoke<RemoteWorkspaceStatus>("remote_workspace_connect", {
          input: { inviteUri: inviteInput().trim() },
        }),
      { notifyConnection: true },
    );
    if (!errorMsg()) {
      setInviteInput("");
    }
  }

  async function handleConnectProfile(profile: SavedRemoteProfileView) {
    await runAction(
      `connect:${profile.id}`,
      () =>
        localInvoke<RemoteWorkspaceStatus>("remote_workspace_connect", {
          input: { profileId: profile.id },
        }),
      { notifyConnection: true },
    );
  }

  async function handleDisconnect() {
    await runAction(
      "disconnect",
      async () => {
        await localInvoke<RemoteWorkspaceStatus>("remote_workspace_disconnect");
        return localInvoke<RemoteWorkspaceStatus>("remote_workspace_update_startup_prefs", {
          startupMode: null,
          lastTarget: "local",
        });
      },
      { notifyConnection: true },
    );
  }

  async function handleRemoveProfile(profile: SavedRemoteProfileView) {
    const ok = await askConfirm({
      title: `移除远程电脑「${profile.name}」？`,
      message: "移除后将清除本机保存的连接令牌与指纹，下次连接需重新输入配对码。",
      confirmLabel: "移除",
      cancelLabel: "取消",
      tone: "danger",
    });
    if (!ok) return;
    await runAction(
      `rm-profile:${profile.id}`,
      () => localInvoke<RemoteWorkspaceStatus>("remote_workspace_remove_profile", { profileId: profile.id }),
      { notifyConnection: true },
    );
  }

  async function toggleHostEnabled(enabled: boolean) {
    const st = status();
    if (!st) return;
    const config: RemoteHostConfig = { ...st.hostConfig, enabled };
    await runAction(
      "host-toggle",
      () => localInvoke<RemoteWorkspaceStatus>("remote_workspace_update_host_config", { config }),
      { resetDraft: true },
    );
  }

  async function saveHostConfig() {
    const st = status();
    if (!st) return;
    const portNum = Number.parseInt(portDraft().trim(), 10);
    const config: RemoteHostConfig = {
      ...st.hostConfig,
      hostName: hostNameDraft().trim(),
      port: Number.isFinite(portNum) && portNum >= 1024 && portNum <= 65535 ? portNum : 47600,
      bindHost: bindHostDraft(),
      publicAddress: publicAddrDraft().trim(),
      allowSnapshotHandoff: allowSnapshotDraft(),
    };
    await runAction(
      "host-save",
      () => localInvoke<RemoteWorkspaceStatus>("remote_workspace_update_host_config", { config }),
      { resetDraft: true },
    );
  }

  async function handleRevokeClient(dev: TrustedRemoteClientDevice) {
    const ok = await askConfirm({
      title: `撤销「${dev.name}」的访问权限？`,
      message: "撤销后该远端客户端将立即断开，原有令牌作废，必须重新生成配对码才能再次连入。",
      confirmLabel: "撤销并踢下线",
      cancelLabel: "保留",
      tone: "danger",
    });
    if (!ok) return;
    await runAction(`revoke:${dev.id}`, () =>
      localInvoke<RemoteWorkspaceStatus>("remote_workspace_revoke_client", { clientId: dev.id }),
    );
  }

  const hostPill = createMemo(() => {
    const st = status();
    if (!st || !st.hostEnabled) return { text: "宿主未开启", cls: "" };
    if (st.hostStatus === "listening") return { text: `监听中 :${st.listenPort}`, cls: "is-online" };
    if (st.hostStatus === "error") return { text: "端口启动失败", cls: "is-error" };
    return { text: "离线", cls: "" };
  });

  return (
    <section class="settings-section remote-ws-page">
      <div class="settings-section-head">
        <div>
          <h2>远程电脑</h2>
          <p>
            公司端输入家里 IP:端口 与配对码，通过 TLS 1.3 证书指纹钉扎加密直连家里 AntiCode：本机原生渲染界面，1:1 接管家里全部项目、SSH 主机、对话、代码、Diff、Git 与终端。
          </p>
        </div>
        <div class="settings-head-actions">
          <span class={`mobile-link-status-pill ${hostPill().cls}`}>
            <span class="mobile-link-dot" />
            {hostPill().text}
          </span>
          <button
            type="button"
            class="secondary compact"
            disabled={!!busy()}
            onClick={() => void refresh(false)}
          >
            <RefreshCw size={ICON_SIZE.sm} />
            刷新
          </button>
        </div>
      </div>

      <Show when={errorMsg() || status()?.hostError}>
        <div class="mobile-link-error-banner" role="alert">
          <AlertTriangle size={ICON_SIZE.md} />
          <div>{errorMsg() || status()?.hostError}</div>
        </div>
      </Show>

      {/* Card 1: Company side — Connect to remote home AntiCode */}
      <div class="settings-card">
        <div class="settings-card-head">
          <div class="settings-card-title">
            <PlugZap size={ICON_SIZE.md} />
            <h3>连接远程 AntiCode（公司端）</h3>
          </div>
          <span class="mobile-link-badge">TLS 1.3 · WSS</span>
        </div>

        <Show when={status()?.clientSession}>
          {(sess) => (
            <div class="remote-ws-active-banner">
              <div class="remote-ws-active-info">
                <strong>
                  <ShieldCheck size={ICON_SIZE.md} aria-hidden="true" />
                  <span>正在远程操控：{sess().hostName}</span>
                </strong>
                <span>
                  地址：<span class="mobile-link-mono">{sess().address}</span> · 指纹已钉扎：
                  <span class="mobile-link-mono">{sess().fingerprint.slice(0, 19)}…</span>
                </span>
              </div>
              <div class="remote-ws-actions-row">
                <Show when={props.onBackToWorkspace}>
                  <button
                    type="button"
                    class="primary compact"
                    onClick={() => props.onBackToWorkspace?.()}
                  >
                    回到工作区
                  </button>
                </Show>
                <button
                  type="button"
                  class="secondary compact"
                  disabled={!!busy()}
                  onClick={() => void handleDisconnect()}
                >
                  <Unplug size={ICON_SIZE.sm} />
                  断开并切回本机
                </button>
              </div>
            </div>
          )}
        </Show>

        <Show when={!status()?.clientSession}>
          <div class="general-preset-row" role="group" aria-label="连接方式">
            <button
              type="button"
              class="general-preset-btn"
              classList={{ active: connectTab() === "manual" }}
              onClick={() => setConnectTab("manual")}
            >
              输入 IP:端口 + 配对码
            </button>
            <button
              type="button"
              class="general-preset-btn"
              classList={{ active: connectTab() === "invite" }}
              onClick={() => setConnectTab("invite")}
            >
              粘贴完整连接码
            </button>
          </div>

          <Show when={connectTab() === "manual"}>
            <div class="remote-ws-connect-form">
              <div class="mobile-link-form-grid">
                <div class="mobile-link-field">
                  <label for="rw-addr">家里 IP:端口（或域名:端口）</label>
                  <input
                    id="rw-addr"
                    type="text"
                    placeholder="例如：203.0.113.10:47600 或 100.64.0.5:47600"
                    value={addrInput()}
                    onInput={(e) => setAddrInput(e.currentTarget.value)}
                  />
                  <small>不填端口时默认使用 47600。</small>
                </div>
                <div class="mobile-link-field">
                  <label for="rw-code">8 位一次性配对码</label>
                  <input
                    id="rw-code"
                    type="text"
                    placeholder="例如：7K9P-3MX2"
                    value={pairCodeInput()}
                    onInput={(e) => setPairCodeInput(e.currentTarget.value)}
                  />
                  <small>在家里 AntiCode 点击「生成配对码」获取，10 分钟内有效。</small>
                </div>
                <div class="mobile-link-field is-full">
                  <label for="rw-fp">TLS 证书指纹（可选，强烈建议用于公网校验）</label>
                  <input
                    id="rw-fp"
                    type="text"
                    placeholder="留空将在首次配对时自动钉扎，后续连接强制校验防中间人"
                    value={fpInput()}
                    onInput={(e) => setFpInput(e.currentTarget.value)}
                  />
                </div>
              </div>
              <div class="remote-ws-actions-row">
                <button
                  type="button"
                  class="primary compact"
                  disabled={!!busy()}
                  onClick={() => void handleConnectManual()}
                >
                  <Link2 size={ICON_SIZE.sm} />
                  {busy() === "connect" ? "正在加密连接…" : "配对并连接家里 AntiCode"}
                </button>
              </div>
            </div>
          </Show>

          <Show when={connectTab() === "invite"}>
            <div class="remote-ws-connect-form">
              <div class="mobile-link-field">
                <label for="rw-invite">粘贴家里生成的连接码</label>
                <textarea
                  id="rw-invite"
                  placeholder="anticode://connect?d=..."
                  value={inviteInput()}
                  onInput={(e) => setInviteInput(e.currentTarget.value)}
                />
                <small>自动包含家里地址、TLS 证书指纹和一次性配对码，免手动核对。</small>
              </div>
              <div class="remote-ws-actions-row">
                <button
                  type="button"
                  class="primary compact"
                  disabled={!!busy()}
                  onClick={() => void handleConnectInvite()}
                >
                  <Link2 size={ICON_SIZE.sm} />
                  {busy() === "connect" ? "正在加密连接…" : "一键配对并连接"}
                </button>
              </div>
            </div>
          </Show>
        </Show>

        <Show when={(status()?.savedProfiles.length ?? 0) > 0}>
          <div class="general-divider" />
          <div class="mobile-link-field">
            <label>已保存的远程电脑（免配对码一键直连）</label>
            <div class="mobile-link-phone-list">
              <For each={status()!.savedProfiles}>
                {(profile) => {
                  const isCurrent = () => status()?.clientSession?.profileId === profile.id;
                  return (
                    <div class="mobile-link-phone-item">
                      <div class="mobile-link-phone-main">
                        <div class="mobile-link-phone-title">
                          <strong>{profile.name}</strong>
                          <span class="mobile-link-badge">{profile.address}</span>
                          <Show when={isCurrent()}>
                            <span class="mobile-link-badge is-online">当前已连</span>
                          </Show>
                        </div>
                        <div class="mobile-link-phone-sub">
                          <span>
                            指纹：<span class="mobile-link-mono">{profile.fingerprint.slice(0, 24)}…</span>
                          </span>
                          <span>最近连接：{formatRelative(profile.lastConnectedMs)}</span>
                        </div>
                      </div>
                      <div class="remote-ws-actions-row">
                        <Show when={!isCurrent()}>
                          <button
                            type="button"
                            class="primary compact"
                            disabled={!!busy()}
                            onClick={() => void handleConnectProfile(profile)}
                          >
                            {busy() === `connect:${profile.id}` ? "连接中…" : "一键连接"}
                          </button>
                        </Show>
                        <IconButton
                          size="md"
                          variant="secondary"
                          class="danger-text"
                          label={`移除远程电脑「${profile.name}」`}
                          disabled={!!busy()}
                          onClick={() => void handleRemoveProfile(profile)}
                        >
                          <Trash2 size={ICON_SIZE.sm} />
                        </IconButton>
                      </div>
                    </div>
                  );
                }}
              </For>
            </div>
          </div>
        </Show>
      </div>

      {/* Card 2: Home side — Expose this desktop as an encrypted remote host */}
      <div class="settings-card">
        <div class="settings-card-head">
          <div class="settings-card-title">
            <Monitor size={16} />
            <h3>开放本机供远程连接（家里宿主机端）</h3>
          </div>
          <div class="settings-card-actions">
            <button
              type="button"
              class="primary compact"
              disabled={!hostFormDirty() || !!busy()}
              onClick={() => void saveHostConfig()}
            >
              {busy() === "host-save" ? "保存中…" : "保存宿主配置"}
            </button>
          </div>
        </div>

        <div class="general-setting-row">
          <div class="general-setting-info">
            <strong>启用远程电脑接入</strong>
            <p>
              开启后在本机监听 TLS 1.3 加密 WebSocket 端口，仅放行已配对并持有效设备令牌的 AntiCode 客户端；所有控制指令与流式通道端到端加密。
            </p>
          </div>
          <label class="switch" aria-label="启用远程电脑接入">
            <input
              type="checkbox"
              checked={status()?.hostEnabled ?? false}
              disabled={loading() || !!busy()}
              onChange={(e) => void toggleHostEnabled(e.currentTarget.checked)}
            />
            <span class="switch-slider" />
          </label>
        </div>

        <Show when={status()?.hostEnabled}>
          <div class="general-divider" />
          <Show
            when={status()?.activeInvite && inviteRemainingSec() > 0 ? status()!.activeInvite : null}
            fallback={
              <div class="remote-ws-actions-row">
                <button
                  type="button"
                  class="primary compact"
                  disabled={!!busy()}
                  onClick={() =>
                    void runAction("invite", () =>
                      localInvoke<RemoteWorkspaceStatus>("remote_workspace_create_invite"),
                    )
                  }
                >
                  <KeyRound size={ICON_SIZE.sm} />
                  生成一次性配对码（10 分钟有效）
                </button>
                <Show when={status()?.fingerprint}>
                  <span class="remote-ws-fingerprint-hint">
                    TLS 指纹：<span class="mobile-link-mono">{status()!.fingerprint}</span>
                  </span>
                </Show>
              </div>
            }
          >
            {(inv) => (
              <div class="remote-ws-invite-box">
                <div class="mobile-link-pending-head">
                  <div>
                    <strong>新设备配对码已生成（有效倒计时 {formatCountdown(inviteRemainingSec())}）</strong>
                    <p>
                      在公司电脑输入地址 <span class="mobile-link-mono">{inv().address}</span> 与下方配对码，或直接复制完整连接码粘贴即可完成安全配对。
                    </p>
                  </div>
                </div>
                <div class="remote-ws-code-display">{inv().code}</div>
                <div class="remote-ws-actions-row">
                  <button
                    type="button"
                    class="primary compact"
                    onClick={() => void handleCopy("uri", inv().uri)}
                  >
                    <Show when={copiedKey() === "uri"} fallback={<Copy size={ICON_SIZE.sm} />}>
                      <Check size={ICON_SIZE.sm} />
                    </Show>
                    {copiedKey() === "uri" ? "已复制完整连接码" : "复制完整连接码"}
                  </button>
                  <button
                    type="button"
                    class="secondary compact"
                    onClick={() => void handleCopy("code", inv().code)}
                  >
                    <Show when={copiedKey() === "code"} fallback={<Copy size={ICON_SIZE.sm} />}>
                      <Check size={ICON_SIZE.sm} />
                    </Show>
                    {copiedKey() === "code" ? "已复制配对码" : "仅复制配对码"}
                  </button>
                  <button
                    type="button"
                    class="secondary compact"
                    disabled={!!busy()}
                    onClick={() =>
                      void runAction("cancel-invite", () =>
                        localInvoke<RemoteWorkspaceStatus>("remote_workspace_cancel_invite"),
                      )
                    }
                  >
                    作废配对码
                  </button>
                </div>
              </div>
            )}
          </Show>
        </Show>

        <div class="general-divider" />
        <div class="mobile-link-form-grid">
          <div class="mobile-link-field">
            <label for="rw-host-name">本机显示名称</label>
            <input
              id="rw-host-name"
              type="text"
              maxLength={64}
              placeholder="例如：家里 Mac Studio"
              value={hostNameDraft()}
              onInput={(e) => {
                setHostNameDraft(e.currentTarget.value);
                setHostFormDirty(true);
              }}
            />
          </div>
          <div class="mobile-link-field">
            <label for="rw-port">加密监听端口（TCP）</label>
            <input
              id="rw-port"
              type="number"
              min={1024}
              max={65535}
              value={portDraft()}
              onInput={(e) => {
                setPortDraft(e.currentTarget.value);
                setHostFormDirty(true);
              }}
            />
            <small>默认 47600；路由器端口转发或 Tailscale 放行此 TCP 端口即可。</small>
          </div>
          <div class="mobile-link-field">
            <label for="rw-public-addr">公网 / DDNS / 组网地址（可选）</label>
            <input
              id="rw-public-addr"
              type="text"
              placeholder="例如：home.example.com:47600 或 100.64.0.5:47600"
              value={publicAddrDraft()}
              onInput={(e) => {
                setPublicAddrDraft(e.currentTarget.value);
                setHostFormDirty(true);
              }}
            />
            <small>填入后生成的连接码会自动携带此地址。</small>
          </div>
          <div class="mobile-link-field">
            <label for="rw-bind">监听网卡</label>
            <CustomSelect
              id="rw-bind"
              class="remote-ws-select"
              ariaLabel="监听网卡"
              value={bindHostDraft()}
              options={BIND_HOST_OPTIONS}
              onChange={(val) => {
                setBindHostDraft(val);
                setHostFormDirty(true);
              }}
            />
          </div>
        </div>

        <div class="general-divider" />
        <div class="general-setting-row">
          <div class="general-setting-info">
            <strong>轻量现场接力快照</strong>
            <p>记录上次活跃的对话和打开的文件标签，切回或连入时自动恢复现场（不做双端实时画面回显）。</p>
          </div>
          <label class="switch" aria-label="轻量现场接力快照">
            <input
              type="checkbox"
              checked={allowSnapshotDraft()}
              onChange={(e) => {
                setAllowSnapshotDraft(e.currentTarget.checked);
                setHostFormDirty(true);
              }}
            />
            <span class="switch-slider" />
          </label>
        </div>

        <Show when={(status()?.localAddrs.length ?? 0) > 0}>
          <div class="general-divider" />
          <div class="mobile-link-field">
            <label>本机局域网监听地址</label>
            <div class="mobile-link-addrs">
              <For each={status()!.localAddrs}>
                {(addr) => <span class="mobile-link-addr-chip">{addr}</span>}
              </For>
            </div>
          </div>
        </Show>
      </div>

      {/* Card 3: Trusted remote clients */}
      <div class="settings-card">
        <div class="settings-card-head">
          <div class="settings-card-title">
            <Globe size={16} />
            <h3>已授权的远端电脑</h3>
          </div>
          <span class="mobile-link-badge">
            在线 {status()?.connectedClients.length ?? 0} / 总计 {status()?.trustedClients.length ?? 0}
          </span>
        </div>
        <Show
          when={(status()?.trustedClients.length ?? 0) > 0}
          fallback={
            <div class="mobile-link-empty">
              暂无已授权的远端 AntiCode 客户端。在上方开启接入并生成配对码，公司电脑配对后即可在此管理。
            </div>
          }
        >
          <div class="mobile-link-phone-list">
            <For each={status()!.trustedClients}>
              {(dev) => {
                const live = () => connectedById().get(dev.id);
                return (
                  <div class="mobile-link-phone-item">
                    <div class="mobile-link-phone-main">
                      <div class="mobile-link-phone-title">
                        <strong>{dev.name}</strong>
                        <Show when={dev.system}>
                          <span class="mobile-link-badge">{dev.system}</span>
                        </Show>
                        <span class={`mobile-link-badge ${live() ? "is-online" : ""}`}>
                          {live() ? `在线 · ${live()!.remoteIp}` : "离线"}
                        </span>
                      </div>
                      <div class="mobile-link-phone-sub">
                        <Show when={dev.lastIp}>
                          <span>最近 IP：{dev.lastIp}</span>
                        </Show>
                        <span>
                          最近活跃：{live() ? "当前在线" : formatRelative(dev.lastSeenMs ?? dev.pairedAtMs)}
                        </span>
                      </div>
                    </div>
                    <button
                      type="button"
                      class="secondary compact danger-text"
                      disabled={!!busy()}
                      onClick={() => void handleRevokeClient(dev)}
                    >
                      <Trash2 size={ICON_SIZE.sm} />
                      撤销权限
                    </button>
                  </div>
                );
              }}
            </For>
          </div>
        </Show>
      </div>
    </section>
  );
}
