import { invoke } from "../lib/backend";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import {
  Check,
  Copy,
  ExternalLink,
  KeyRound,
  Loader2,
  LogIn,
  RefreshCw,
  X,
} from "lucide-solid";
import { Show, createEffect, createSignal, onCleanup, type JSX } from "solid-js";
import { copyText } from "../lib/clipboard";
import { commonText } from "../locales/zh-CN";
import { Button, ICON_SIZE, IconButton, Input, ModalShell } from "./ui";
import "./AccountAuthModal.css";

type AccountLoginSessionInfo = {
  active: boolean;
  authUrl: string | null;
  mode: string;
};

type AccountAuthStatus = {
  signedIn: boolean;
  accountName: string;
  email: string;
  loginActive: boolean;
  loginUrl: string | null;
  loginMode: string | null;
  isSsh: boolean;
};

type SubmitLoginCodeResult = {
  accepted: boolean;
  retryError: string | null;
  signedIn: boolean;
};

export type AccountAuthModalProps = {
  host: string | null;
  hostLabel?: string;
  currentAccountName?: string;
  currentEmail?: string;
  onClose: () => void;
  onSignedIn: (host: string) => void;
};

export function AccountAuthModal(props: AccountAuthModalProps): JSX.Element {
  const [starting, setStarting] = createSignal(false);
  const [switching, setSwitching] = createSignal(false);
  const [submitting, setSubmitting] = createSignal(false);
  const [authUrl, setAuthUrl] = createSignal<string | null>(null);
  const [mode, setMode] = createSignal<"loopback" | "auth_code">("loopback");
  const [codeInput, setCodeInput] = createSignal("");
  const [error, setError] = createSignal<string | null>(null);
  const [copiedUrl, setCopiedUrl] = createSignal(false);

  let completed = false;
  let activeHost: string | null = null;

  async function startFlow(host: string, preferAuthCode: boolean | null = null) {
    setStarting(true);
    setError(null);
    setAuthUrl(null);
    setCodeInput("");
    try {
      const info = await invoke<AccountLoginSessionInfo>("start_account_login", {
        host,
        openBrowser: true,
        preferAuthCode,
      });
      if (activeHost !== host) return;
      setAuthUrl(info.authUrl);
      setMode(info.mode === "auth_code" ? "auth_code" : "loopback");
    } catch (err) {
      if (activeHost !== host) return;
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (activeHost === host) setStarting(false);
    }
  }

  async function switchToCodeMode() {
    const host = props.host;
    if (!host || switching()) return;
    setSwitching(true);
    setError(null);
    try {
      const info = await invoke<AccountLoginSessionInfo>("switch_account_login_to_code", {
        host,
        openBrowser: true,
      });
      if (activeHost !== host) return;
      if (info.authUrl) setAuthUrl(info.authUrl);
      setMode("auth_code");
    } catch (err) {
      if (activeHost !== host) return;
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (activeHost === host) setSwitching(false);
    }
  }

  async function submitCode(event?: SubmitEvent) {
    event?.preventDefault();
    const host = props.host;
    const raw = codeInput().trim();
    if (!host || !raw || submitting()) return;
    setSubmitting(true);
    setError(null);
    try {
      const res = await invoke<SubmitLoginCodeResult>("submit_account_login_code", {
        host,
        code: raw,
      });
      if (activeHost !== host) return;
      if (!res.accepted) {
        setError(res.retryError || "授权码校验未通过，请重新复制完整的回调链接或授权码。");
        return;
      }
      completed = true;
      props.onSignedIn(host);
      props.onClose();
    } catch (err) {
      if (activeHost !== host) return;
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (activeHost === host) setSubmitting(false);
    }
  }

  function handleCancelClose() {
    const host = props.host;
    if (host && !completed) {
      void invoke("cancel_account_login", { host }).catch(() => {});
    }
    props.onClose();
  }

  createEffect(() => {
    const host = props.host;
    if (!host) {
      activeHost = null;
      completed = false;
      setAuthUrl(null);
      setError(null);
      setCodeInput("");
      return;
    }

    activeHost = host;
    completed = false;
    void startFlow(host, null);

    let unlisten: UnlistenFn | undefined;
    let alive = true;

    void listen<{ host?: string; signedIn?: boolean }>("app:account-auth-changed", (event) => {
      if (!alive || completed) return;
      if (event.payload?.host === host && event.payload?.signedIn === true) {
        completed = true;
        props.onSignedIn(host);
        props.onClose();
      }
    }).then((fn) => {
      if (alive) unlisten = fn;
      else fn();
    });

    // Fallback status polling for loopback completion in case event was missed
    const pollTimer = window.setInterval(() => {
      if (!alive || completed || starting() || !authUrl()) return;
      void invoke<AccountAuthStatus>("account_auth_status", { host })
        .then((st) => {
          if (!alive || completed) return;
          if (!st.loginActive && st.signedIn) {
            completed = true;
            props.onSignedIn(host);
            props.onClose();
          }
        })
        .catch(() => {});
    }, 1800);

    onCleanup(() => {
      alive = false;
      window.clearInterval(pollTimer);
      unlisten?.();
      if (!completed && activeHost === host) {
        void invoke("cancel_account_login", { host }).catch(() => {});
      }
    });
  });

  const isSwitchingAccount = () => Boolean(props.currentEmail || props.currentAccountName);

  async function handleCopyUrl() {
    const url = authUrl();
    if (!url) return;
    if (!(await copyText(url))) return;
    setCopiedUrl(true);
    window.setTimeout(() => setCopiedUrl(false), 1600);
  }

  return (
    <ModalShell
      open={Boolean(props.host)}
      onClose={handleCancelClose}
      size="md"
      ariaLabelledBy="acct-auth-modal-title"
      backdropClass="acct-auth-backdrop"
      bodyClass="acct-auth-body"
      header={
        <div class="acct-auth-head">
          <div class="acct-auth-title-wrap">
            <span class="acct-auth-icon" aria-hidden="true">
              <LogIn size={ICON_SIZE.md} />
            </span>
            <div class="ag-modal-heading">
              <h2 id="acct-auth-modal-title" class="ag-modal-title">
                {isSwitchingAccount() ? "切换 Google 账号" : "登录 Google 账号"}
              </h2>
              <p class="ag-modal-subtitle acct-auth-sub">
                目标主机：{props.hostLabel || props.host}
                <Show when={props.currentEmail || props.currentAccountName}>
                  {`（当前：${props.currentEmail || props.currentAccountName}）`}
                </Show>
              </p>
            </div>
          </div>
          <IconButton
            size="md"
            variant="ghost"
            label={commonText.close}
            onClick={handleCancelClose}
          >
            <X size={ICON_SIZE.md} />
          </IconButton>
        </div>
      }
    >
      <Show when={props.host}>
        {(host) => (
          <>
            <Show when={starting()}>
              <div class="acct-auth-loading">
                <Loader2 size={ICON_SIZE.md} class="acct-auth-spin" />
                <span>正在向语言服务请求 Google 登录链接…</span>
              </div>
            </Show>

            <Show when={!starting() && authUrl()}>
              <>
                <div class="acct-auth-step-box">
                    <div class="acct-auth-step-title">
                      第 1 步：在浏览器中完成 Google 账号授权
                    </div>
                    <p class="acct-auth-step-desc">
                      已尝试自动拉起系统默认浏览器。如果未弹出，或希望在其他浏览器 / 配置文件中登录，请点击下方按钮打开或复制链接。
                    </p>
                    <div class="acct-auth-url-actions">
                      <Button
                        size="lg"
                        variant="primary"
                        onClick={() => {
                          void invoke("open_account_login_browser", { host: host() }).catch(
                            (err) => setError(err instanceof Error ? err.message : String(err)),
                          );
                        }}
                      >
                        <ExternalLink size={ICON_SIZE.sm} />
                        <span>打开 Google 登录页</span>
                      </Button>
                      <Button
                        size="lg"
                        variant="secondary"
                        onClick={() => void handleCopyUrl()}
                      >
                        <Show when={copiedUrl()} fallback={<Copy size={ICON_SIZE.sm} />}>
                          <Check size={ICON_SIZE.sm} />
                        </Show>
                        <span>{copiedUrl() ? "已复制链接" : "复制登录链接"}</span>
                      </Button>
                    </div>
                  </div>

                  <Show
                    when={mode() === "auth_code"}
                    fallback={
                      <div class="acct-auth-waiting-box">
                        <div class="acct-auth-waiting-row">
                          <Loader2 size={ICON_SIZE.sm} class="acct-auth-spin" />
                          <span>等待浏览器回调完成，授权成功后将自动关闭此窗口…</span>
                        </div>
                        <button
                          type="button"
                          class="acct-auth-link-btn"
                          disabled={switching()}
                          onClick={() => void switchToCodeMode()}
                        >
                          <KeyRound size={ICON_SIZE.xs} />
                          <span>
                            {switching()
                              ? "正在切换为授权码模式…"
                              : "浏览器无法自动回调？改用粘贴授权码"}
                          </span>
                        </button>
                      </div>
                    }
                  >
                    <form class="acct-auth-code-form" onSubmit={(e) => void submitCode(e)}>
                      <label class="acct-auth-step-title" for="acct-auth-code-input">
                        第 2 步：粘贴回调链接或授权码
                      </label>
                      <p class="acct-auth-step-desc">
                        完成授权后，将页面显示的授权码或浏览器地址栏里的完整回调 URL 粘贴到下方：
                      </p>
                      <Input
                        id="acct-auth-code-input"
                        size="lg"
                        class="acct-auth-code-input"
                        type="password"
                        autocomplete="off"
                        spellcheck={false}
                        placeholder="粘贴授权码（4/0A...）或完整回调链接"
                        value={codeInput()}
                        onInput={(e) => setCodeInput(e.currentTarget.value)}
                      />
                      <div class="acct-auth-form-actions">
                        <Button
                          size="lg"
                          variant="secondary"
                          onClick={handleCancelClose}
                        >
                          {commonText.cancel}
                        </Button>
                        <Button
                          type="submit"
                          size="lg"
                          variant="primary"
                          loading={submitting()}
                          disabled={!codeInput().trim() || submitting()}
                        >
                          <Show when={submitting()}>
                            <Loader2 size={ICON_SIZE.sm} class="acct-auth-spin" />
                          </Show>
                          <span>{submitting() ? "正在验证…" : "完成登录"}</span>
                        </Button>
                      </div>
                    </form>
                  </Show>
                </>
            </Show>

            <Show when={error()}>
              {(msg) => (
                <div class="acct-auth-error" role="alert">
                  <span>{msg()}</span>
                  <Show when={!authUrl() && !starting()}>
                    <Button
                      size="md"
                      variant="secondary"
                      onClick={() => void startFlow(host(), null)}
                    >
                      <RefreshCw size={ICON_SIZE.xs} />
                      <span>重试</span>
                    </Button>
                  </Show>
                </div>
              )}
            </Show>
          </>
        )}
      </Show>
    </ModalShell>
  );
}
