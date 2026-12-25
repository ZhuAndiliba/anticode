import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import {
  AlertTriangle,
  Bell,
  Check,
  Copy,
  ExternalLink,
  Globe,
  Heart,
  QrCode,
  RefreshCw,
  ShieldCheck,
  Smartphone,
  Trash2,
  Wifi,
  X,
} from "lucide-solid";
import { For, Show, createEffect, createMemo, createSignal, onCleanup, onMount } from "solid-js";
import { copyText } from "../lib/clipboard";
import type {
  ConnectedPhoneView,
  MobileLinkConfig,
  MobileLinkStatus,
  MobileRelayMode,
  PairedPhone,
} from "../types";
import { askConfirm } from "./ConfirmDialog";
import { ICON_SIZE } from "./ui";
import "./SettingsMobileLinkTab.css";

export type SettingsMobileLinkTabProps = {
  searchQuery?: string;
  onConnectedCountChange?: (count: number) => void;
};

const BAOCODE_WEBSITE_URL = "https://baocode.dev";
const BAOCODE_GITHUB_URL = "https://github.com/baocode-dev/baocode";

const RELAY_MODE_OPTIONS: ReadonlyArray<{
  value: MobileRelayMode;
  label: string;
  desc: string;
}> = [
  {
    value: "auto",
    label: "自动（直连优先 + 中继兜底）",
    desc: "局域网内自动走 UDP 直连，外出跨网自动 P2P 打洞或通过 BaoCode 中继加密转发。",
  },
  {
    value: "direct",
    label: "仅直连（无中继）",
    desc: "不连接任何中继服务器，仅限同局域网或自定义公网 UDP 端口直连。",
  },
  {
    value: "custom",
    label: "自定义中继",
    desc: "直连优先，跨网时通过你自建的 Iroh 中继节点建立端到端加密连接。",
  },
];

function transportLabel(st: MobileLinkStatus | null): { text: string; cls: string } {
  if (!st || !st.enabled) return { text: "未开启", cls: "" };
  switch (st.transportStatus) {
    case "online":
      return {
        text: st.config.relayMode === "direct" ? "局域网直连就绪" : "已就绪",
        cls: "is-online",
      };
    case "starting":
      return { text: "正在启动节点…", cls: "is-starting" };
    case "degraded":
      return { text: "中继连接中（局域网可用）", cls: "is-degraded" };
    case "error":
      return { text: "启动异常", cls: "is-error" };
    default:
      return { text: "离线", cls: "" };
  }
}

function pathBadge(conn: ConnectedPhoneView | undefined): { label: string; cls: string } {
  if (!conn) return { label: "离线", cls: "" };
  if (conn.away) return { label: "后台待机", cls: "is-online" };
  const p = conn.path;
  if (!p) return { label: "已连接", cls: "is-online" };
  const rtt = typeof p.rttMs === "number" ? ` · ${p.rttMs}ms` : "";
  if (p.kind === "lan") return { label: `局域网直连${rtt}`, cls: "is-lan" };
  if (p.kind === "direct") return { label: `P2P 直连${rtt}`, cls: "is-online" };
  return { label: `中继连接${rtt}`, cls: "is-online" };
}

function formatRelativeTime(ms?: number | null): string {
  if (!ms || !Number.isFinite(ms)) return "未知";
  const diffSec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  if (diffSec < 60) return "刚刚";
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)} 分钟前`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)} 小时前`;
  return new Date(ms).toLocaleDateString("zh-CN");
}

function svgDataUrl(svg: string): string {
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}

export function SettingsMobileLinkTab(props: SettingsMobileLinkTabProps) {
  const [status, setStatus] = createSignal<MobileLinkStatus | null>(null);
  const [loading, setLoading] = createSignal(true);
  const [busy, setBusy] = createSignal<string | null>(null);
  const [errorMsg, setErrorMsg] = createSignal<string | null>(null);
  const [copiedKey, setCopiedKey] = createSignal<string | null>(null);
  const [nowMs, setNowMs] = createSignal(Date.now());

  const [deviceNameDraft, setDeviceNameDraft] = createSignal("");
  const [relayModeDraft, setRelayModeDraft] = createSignal<MobileRelayMode>("auto");
  const [directPortDraft, setDirectPortDraft] = createSignal("47500");
  const [publicAddrDraft, setPublicAddrDraft] = createSignal("");
  const [customRelaysDraft, setCustomRelaysDraft] = createSignal("https://relay-hk1.baocode.dev");
  const [formDirty, setFormDirty] = createSignal(false);

  function syncDraftsFromStatus(next: MobileLinkStatus, force = false) {
    if (!force && formDirty()) return;
    setDeviceNameDraft(next.config.deviceName || next.deviceName || "");
    setRelayModeDraft((next.config.relayMode as MobileRelayMode) || "auto");
    setDirectPortDraft(String(next.config.directPort || 47500));
    setPublicAddrDraft(next.config.publicAddress || "");
    setCustomRelaysDraft((next.config.customRelays || ["https://relay-hk1.baocode.dev"]).join("\n"));
    setFormDirty(false);
  }

  async function refreshStatus(forceDraftSync = false) {
    try {
      const next = await invoke<MobileLinkStatus>("mobile_link_status");
      setStatus(next);
      syncDraftsFromStatus(next, forceDraftSync);
      props.onConnectedCountChange?.(next.connectedPhones.length);
      setErrorMsg(null);
    } catch (err) {
      setErrorMsg(String(err));
    } finally {
      setLoading(false);
    }
  }

  onMount(() => {
    void refreshStatus(true);
    let unlisten: (() => void) | undefined;
    void listen("mobile-link-status-changed", () => {
      void refreshStatus(false);
    }).then((fn) => {
      unlisten = fn;
    });
    const timer = window.setInterval(() => setNowMs(Date.now()), 1000);
    onCleanup(() => {
      unlisten?.();
      window.clearInterval(timer);
    });
  });

  createEffect(() => {
    const st = status();
    if (st) {
      props.onConnectedCountChange?.(st.connectedPhones.length);
    }
  });

  const connectedById = createMemo(() => {
    const map = new Map<string, ConnectedPhoneView>();
    for (const c of status()?.connectedPhones ?? []) {
      map.set(c.id, c);
    }
    return map;
  });

  const offerRemainingSec = createMemo(() => {
    const exp = status()?.offer?.expiresAtMs;
    if (!exp) return 0;
    return Math.max(0, Math.floor((exp - nowMs()) / 1000));
  });

  function formatCountdown(sec: number): string {
    const m = Math.floor(sec / 60);
    const s = sec % 60;
    return `${m}:${String(s).padStart(2, "0")}`;
  }

  async function runAction(key: string, fn: () => Promise<MobileLinkStatus>, resetDraft = false) {
    setBusy(key);
    setErrorMsg(null);
    try {
      const next = await fn();
      setStatus(next);
      syncDraftsFromStatus(next, resetDraft);
      props.onConnectedCountChange?.(next.connectedPhones.length);
    } catch (err) {
      setErrorMsg(String(err));
    } finally {
      setBusy(null);
    }
  }

  async function toggleEnabled(enabled: boolean) {
    const st = status();
    if (!st) return;
    const config: MobileLinkConfig = {
      ...st.config,
      enabled,
    };
    await runAction(
      "toggle",
      () => invoke<MobileLinkStatus>("mobile_link_update_config", { config }),
      true,
    );
  }

  async function saveNetworkConfig() {
    const st = status();
    if (!st) return;
    const portNum = Number.parseInt(directPortDraft().trim(), 10);
    const relays = customRelaysDraft()
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
    const config: MobileLinkConfig = {
      ...st.config,
      deviceName: deviceNameDraft().trim(),
      relayMode: relayModeDraft(),
      directPort: Number.isFinite(portNum) && portNum >= 1024 && portNum <= 65535 ? portNum : 47500,
      publicAddress: publicAddrDraft().trim(),
      customRelays: relays.length > 0 ? relays : ["https://relay-hk1.baocode.dev"],
    };
    await runAction(
      "save",
      () => invoke<MobileLinkStatus>("mobile_link_update_config", { config }),
      true,
    );
  }

  async function handleCopy(key: string, text: string) {
    await copyText(text);
    setCopiedKey(key);
    window.setTimeout(() => {
      if (copiedKey() === key) setCopiedKey(null);
    }, 1800);
  }

  async function handleOpenBaocodeUrl(url: string) {
    setErrorMsg(null);
    try {
      await invoke("open_baocode_url", { url });
    } catch {
      try {
        await copyText(url);
        setErrorMsg(`无法自动打开浏览器，已将链接复制到剪贴板：${url}`);
      } catch {
        setErrorMsg(`无法自动打开浏览器，请手动访问：${url}`);
      }
    }
  }

  async function handleUnpair(phone: PairedPhone) {
    const ok = await askConfirm({
      title: `取消与「${phone.name}」配对？`,
      message: "取消后该手机将立即断开连接，需重新扫码才能再次接入 AntiCode。",
      confirmLabel: "取消配对",
      cancelLabel: "保留",
      tone: "danger",
    });
    if (!ok) return;
    await runAction(`unpair:${phone.id}`, () =>
      invoke<MobileLinkStatus>("mobile_link_unpair", { phoneId: phone.id }),
    );
  }

  const badge = createMemo(() => transportLabel(status()));

  return (
    <section class="settings-section mobile-link-page">
      <div class="settings-section-head">
        <div>
          <h2>手机互联</h2>
          <p>
            内置 Rust 原生 Iroh 端到端加密传输，直接兼容 BaoCode Mobile App：扫码即可在手机上管理本机与所有已连接 SSH / WSL 主机的对话、审批、文件浏览、Diff 撤销与配额。
          </p>
        </div>
        <div class="settings-head-actions">
          <span class={`mobile-link-status-pill ${badge().cls}`}>
            <span class="mobile-link-dot" />
            {badge().text}
          </span>
          <button
            type="button"
            class="secondary compact"
            disabled={!!busy()}
            onClick={() => void refreshStatus(false)}
          >
            <RefreshCw size={ICON_SIZE.sm} />
            刷新
          </button>
        </div>
      </div>

      <Show when={errorMsg() || status()?.lastError}>
        <div class="mobile-link-error-banner" role="alert">
          <AlertTriangle size={ICON_SIZE.md} />
          <div>{errorMsg() || status()?.lastError}</div>
        </div>
      </Show>

      <Show when={status()?.pendingPairing}>
        {(pending) => (
          <div class="mobile-link-pending-card">
            <div class="mobile-link-pending-head">
              <div>
                <strong>
                  <ShieldCheck size={ICON_SIZE.md} aria-hidden="true" />
                  <span>
                    正在与「{pending().name}」配对
                    <Show when={pending().system}>（{pending().system}）</Show>
                  </span>
                </strong>
                <p>
                  {pending().needsApproval
                    ? "请核对下方 12 位安全码与手机屏幕完全一致，再点击「允许配对」。"
                    : "请核对下方 12 位安全码与手机端一致，并在手机上点击确认完成配对。"}
                </p>
              </div>
            </div>
            <div class="mobile-link-safety-code" aria-label="12 位安全码">
              <For each={pending().safetyCode}>{(group) => <span>{group}</span>}</For>
            </div>
            <div class="mobile-link-pending-actions">
              <button
                type="button"
                class="secondary compact"
                disabled={!!busy()}
                onClick={() =>
                  void runAction("reject", () =>
                    pending().needsApproval
                      ? invoke<MobileLinkStatus>("mobile_link_resolve_pairing", { approve: false })
                      : invoke<MobileLinkStatus>("mobile_link_cancel_pairing"),
                  )
                }
              >
                <X size={ICON_SIZE.sm} />
                {pending().needsApproval ? "拒绝" : "取消配对"}
              </button>
              <Show when={pending().needsApproval}>
                <button
                  type="button"
                  class="primary compact"
                  disabled={!!busy()}
                  onClick={() =>
                    void runAction("approve", () =>
                      invoke<MobileLinkStatus>("mobile_link_resolve_pairing", { approve: true }),
                    )
                  }
                >
                  <Check size={ICON_SIZE.sm} />
                  安全码一致，允许配对
                </button>
              </Show>
            </div>
          </div>
        )}
      </Show>

      <div class="settings-card mobile-link-baocode-card">
        <div class="settings-card-head">
          <div class="settings-card-title">
            <Heart size={ICON_SIZE.sm} aria-hidden="true" />
            <h3>获取手机端 · 致谢 BaoCode</h3>
          </div>
          <span class="mobile-link-badge">Android · iOS</span>
        </div>

        <div class="mobile-link-baocode-body">
          <p>
            AntiCode 手机互联基于开源项目 <strong>BaoCode</strong> 的 <code>BaoCode Link v2</code>{" "}
            协议实现，直接复用 <strong>BaoCode 手机客户端</strong>{" "}
            扫码连接（默认跨网中继亦依托 BaoCode 社区节点，可在下方切换为仅直连或自建中继），部分工作台交互设计也受其启发。
          </p>
          <p>
            手机端（Android APK / iOS TestFlight）请前往 BaoCode 官网按指引获取。感谢 BaoCode
            团队的开源工作，欢迎访问其开源仓库支持原项目。
          </p>
        </div>

        <div class="mobile-link-baocode-actions">
          <button
            type="button"
            class="primary compact"
            onClick={() => void handleOpenBaocodeUrl(BAOCODE_WEBSITE_URL)}
          >
            <ExternalLink size={ICON_SIZE.sm} aria-hidden="true" />
            前往 BaoCode 官网下载手机端
          </button>
          <button
            type="button"
            class="secondary compact"
            onClick={() => void handleOpenBaocodeUrl(BAOCODE_GITHUB_URL)}
          >
            <ExternalLink size={ICON_SIZE.sm} aria-hidden="true" />
            访问 BaoCode GitHub
          </button>
          <button
            type="button"
            class="secondary compact"
            onClick={() => void handleCopy("baocode-url", BAOCODE_WEBSITE_URL)}
          >
            <Show
              when={copiedKey() === "baocode-url"}
              fallback={<Copy size={ICON_SIZE.sm} aria-hidden="true" />}
            >
              <Check size={ICON_SIZE.sm} aria-hidden="true" />
            </Show>
            {copiedKey() === "baocode-url" ? "已复制下载网址" : "复制下载网址"}
          </button>
        </div>

        <div class="mobile-link-meta-row">
          <span>
            官网：<span class="mobile-link-mono">{BAOCODE_WEBSITE_URL}</span>
          </span>
          <span>
            GitHub：<span class="mobile-link-mono">{BAOCODE_GITHUB_URL}</span>
          </span>
        </div>
      </div>

      <div class="settings-card">
        <div class="settings-card-head">
          <div class="settings-card-title">
            <Smartphone size={16} />
            <h3>启用与扫码配对</h3>
          </div>
          <span class="mobile-link-badge">baocode/link/2</span>
        </div>

        <div class="general-setting-row">
          <div class="general-setting-info">
            <strong>启用手机互联</strong>
            <p>
              开启后监听端到端加密 QUIC 端口，允许已配对的 BaoCode 手机端随时接入（所有数据仅在你的设备间点对点加密传输）。
            </p>
          </div>
          <label class="switch" aria-label="启用手机互联">
            <input
              type="checkbox"
              checked={status()?.enabled ?? false}
              disabled={loading() || !!busy()}
              onChange={(e) => void toggleEnabled(e.currentTarget.checked)}
            />
            <span class="switch-slider" />
          </label>
        </div>

        <Show when={status()?.enabled}>
          <div class="general-divider" />
          <div class="mobile-link-pair-grid">
            <Show
              when={status()?.offer && offerRemainingSec() > 0 ? status()!.offer : null}
              fallback={
                <div class="mobile-link-qr-placeholder">
                  <QrCode size={ICON_SIZE.lg} />
                  <span>点击右侧按钮生成临时配对二维码（10 分钟有效）</span>
                </div>
              }
            >
              {(offer) => (
                <div class="mobile-link-qr-box">
                  <img
                    class="mobile-link-qr-img"
                    src={svgDataUrl(offer().qrSvg)}
                    alt="BaoCode 手机配对二维码"
                  />
                </div>
              )}
            </Show>

            <div class="mobile-link-pair-info">
              <ol class="mobile-link-steps">
                <li>
                  在手机上打开 <strong>BaoCode</strong> App，点击「添加电脑 / 扫码配对」（如尚未安装，请先点击上方按钮前往 BaoCode 官网获取）。
                </li>
                <li>扫描左侧二维码（或复制配对链接粘贴），核对 12 位安全码一致即可完成配对。</li>
                <li>配对后即可在手机上实时查看会话流、批准命令/文件操作、浏览代码与 Diff 撤销、切换模型与查看额度。</li>
              </ol>

              <div class="mobile-link-pair-actions">
                <button
                  type="button"
                  class="primary compact"
                  disabled={!!busy()}
                  onClick={() =>
                    void runAction("pair", () =>
                      invoke<MobileLinkStatus>("mobile_link_start_pairing"),
                    )
                  }
                >
                  <QrCode size={ICON_SIZE.sm} />
                  {status()?.offer && offerRemainingSec() > 0 ? "刷新二维码" : "生成配对二维码"}
                </button>
                <Show when={status()?.offer && offerRemainingSec() > 0}>
                  <button
                    type="button"
                    class="secondary compact"
                    onClick={() => void handleCopy("uri", status()!.offer!.uri)}
                  >
                    <Show when={copiedKey() === "uri"} fallback={<Copy size={ICON_SIZE.sm} />}>
                      <Check size={ICON_SIZE.sm} />
                    </Show>
                    {copiedKey() === "uri" ? "已复制配对链接" : "复制配对链接"}
                  </button>
                  <button
                    type="button"
                    class="secondary compact"
                    disabled={!!busy()}
                    onClick={() =>
                      void runAction("cancel", () =>
                        invoke<MobileLinkStatus>("mobile_link_cancel_pairing"),
                      )
                    }
                  >
                    关闭二维码
                  </button>
                </Show>
              </div>

              <div class="mobile-link-meta-row">
                <Show when={status()?.offer && offerRemainingSec() > 0}>
                  <span>有效倒计时：{formatCountdown(offerRemainingSec())}</span>
                </Show>
                <Show when={status()?.fingerprint}>
                  <span>
                    本机指纹：<span class="mobile-link-mono">{status()!.fingerprint}</span>
                  </span>
                </Show>
                <Show when={status()?.relayUrl}>
                  <span>
                    中继：<span class="mobile-link-mono">{status()!.relayUrl}</span>
                  </span>
                </Show>
              </div>
            </div>
          </div>
        </Show>
      </div>

      <div class="settings-card">
        <div class="settings-card-head">
          <div class="settings-card-title">
            <Wifi size={16} />
            <h3>已配对手机</h3>
          </div>
          <span class="mobile-link-badge">
            在线 {status()?.connectedPhones.length ?? 0} / 总计 {status()?.pairedPhones.length ?? 0}
          </span>
        </div>

        <Show
          when={(status()?.pairedPhones.length ?? 0) > 0}
          fallback={
            <div class="mobile-link-empty">
              暂无已配对手机。开启「手机互联」并点击「生成配对二维码」，使用 BaoCode App 扫码即可绑定。
            </div>
          }
        >
          <div class="mobile-link-phone-list">
            <For each={status()?.pairedPhones ?? []}>
              {(phone) => {
                const conn = () => connectedById().get(phone.id);
                const pBadge = () => pathBadge(conn());
                return (
                  <div class="mobile-link-phone-item">
                    <div class="mobile-link-phone-main">
                      <div class="mobile-link-phone-title">
                        <strong>{phone.name}</strong>
                        <Show when={phone.system}>
                          <span class="mobile-link-badge">{phone.system}</span>
                        </Show>
                        <span class={`mobile-link-badge ${pBadge().cls}`}>{pBadge().label}</span>
                        <Show when={phone.push?.token}>
                          <span class="mobile-link-badge">
                            <Bell size={ICON_SIZE.xs} />
                            推送已注册
                          </span>
                        </Show>
                      </div>
                      <div class="mobile-link-phone-sub">
                        <span>
                          指纹：<span class="mobile-link-mono">{phone.fingerprint}</span>
                        </span>
                        <span>
                          最近连接：
                          {conn()
                            ? "当前在线"
                            : formatRelativeTime(phone.lastSeenMs ?? phone.pairedAtMs)}
                        </span>
                      </div>
                    </div>
                    <button
                      type="button"
                      class="secondary compact danger-text"
                      disabled={!!busy()}
                      onClick={() => void handleUnpair(phone)}
                    >
                      <Trash2 size={ICON_SIZE.sm} />
                      取消配对
                    </button>
                  </div>
                );
              }}
            </For>
          </div>
        </Show>
      </div>

      <div class="settings-card">
        <div class="settings-card-head">
          <div class="settings-card-title">
            <Globe size={16} />
            <h3>网络与中继配置</h3>
          </div>
          <div class="settings-card-actions">
            <button
              type="button"
              class="primary compact"
              disabled={!formDirty() || !!busy()}
              onClick={() => void saveNetworkConfig()}
            >
              {busy() === "save" ? "保存中…" : "保存网络配置"}
            </button>
          </div>
        </div>

        <div class="general-preset-row" role="group" aria-label="连接模式">
          <For each={RELAY_MODE_OPTIONS}>
            {(opt) => (
              <button
                type="button"
                class="general-preset-btn"
                classList={{ active: relayModeDraft() === opt.value }}
                onClick={() => {
                  setRelayModeDraft(opt.value);
                  setFormDirty(true);
                }}
              >
                {opt.label}
              </button>
            )}
          </For>
        </div>
        <p class="mobile-link-mode-desc">
          {RELAY_MODE_OPTIONS.find((o) => o.value === relayModeDraft())?.desc}
        </p>

        <div class="mobile-link-form-grid">
          <div class="mobile-link-field">
            <label for="ml-device-name">桌面设备名称</label>
            <input
              id="ml-device-name"
              type="text"
              maxLength={64}
              placeholder="例如：我的 MacBook Pro"
              value={deviceNameDraft()}
              onInput={(e) => {
                setDeviceNameDraft(e.currentTarget.value);
                setFormDirty(true);
              }}
            />
            <small>手机端设备列表中显示的名称，留空默认使用系统主机名。</small>
          </div>

          <div class="mobile-link-field">
            <label for="ml-direct-port">UDP 直连端口</label>
            <input
              id="ml-direct-port"
              type="number"
              min={1024}
              max={65535}
              value={directPortDraft()}
              onInput={(e) => {
                setDirectPortDraft(e.currentTarget.value);
                setFormDirty(true);
              }}
            />
            <small>默认 47500；仅直连模式下请确保该 UDP 端口已在路由器/防火墙放行。</small>
          </div>

          <div class="mobile-link-field is-full">
            <label for="ml-public-addr">公网直连地址（可选）</label>
            <input
              id="ml-public-addr"
              type="text"
              placeholder="例如：203.0.113.10:47500 或 home.example.com:47500"
              value={publicAddrDraft()}
              onInput={(e) => {
                setPublicAddrDraft(e.currentTarget.value);
                setFormDirty(true);
              }}
            />
            <small>如果你有固定公网 IP / DDNS 端口映射，可填在此处供手机端直连。</small>
          </div>

          <Show when={relayModeDraft() === "custom"}>
            <div class="mobile-link-field is-full">
              <label for="ml-custom-relays">自定义中继服务器列表（每行一个 URL）</label>
              <textarea
                id="ml-custom-relays"
                value={customRelaysDraft()}
                onInput={(e) => {
                  setCustomRelaysDraft(e.currentTarget.value);
                  setFormDirty(true);
                }}
              />
              <small>仅支持 https:// 或 http:// 源站地址，例如 https://relay-hk1.baocode.dev。</small>
            </div>
          </Show>
        </div>

        <Show when={(status()?.addrs.length ?? 0) > 0}>
          <div class="general-divider" />
          <div class="mobile-link-field">
            <label>当前自动发现的监听地址</label>
            <div class="mobile-link-addrs">
              <For each={status()!.addrs}>
                {(addr) => <span class="mobile-link-addr-chip">{addr}</span>}
              </For>
            </div>
          </div>
        </Show>
      </div>
    </section>
  );
}
