import { invoke } from "@tauri-apps/api/core";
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
import { Show, createEffect, createMemo, createSignal, onCleanup, type JSX } from "solid-js";
import { Portal } from "solid-js/web";
import { copyText } from "../lib/clipboard";
import { isCompositionKey } from "../lib/composerKeyboard";
import {
  captureOverlayTrigger,
  isTopmostModal,
  restoreOverlayFocus,
  trapOverlayTab,
  type FocusTarget,
} from "../lib/overlayFocus";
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
  let cardRef: HTMLDivElement | undefined;
  let savedTrigger: FocusTarget | null = null;
  const isOpen = createMemo(() => Boolean(props.host));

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

  createEffect(() => {
    if (!isOpen()) return;
    savedTrigger = captureOverlayTrigger(savedTrigger, cardRef);
    queueMicrotask(() => {
      if (isOpen() && cardRef && isTopmostModal(cardRef)) {
        restoreOverlayFocus(cardRef);
      }
    });

    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || isCompositionKey(e) || !isTopmostModal(cardRef)) return;
      if (e.key === "Escape") {
        e.preventDefault();
        handleCancelClose();
      } else if (cardRef) {
        trapOverlayTab(e, cardRef);
      }
    };
    window.addEventListener("keydown", onKey, true);

    onCleanup(() => {
      window.removeEventListener("keydown", onKey, true);
      queueMicrotask(() => {
        if (!isOpen()) {
          const trigger = savedTrigger;
          savedTrigger = null;
          restoreOverlayFocus(trigger);
        }
      });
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
    <Show when={props.host}>
      {(host) => (
        <Portal>
          <div
            class="acct-auth-backdrop"
            role="dialog"
            aria-modal="true"
            aria-label={isSwitchingAccount() ? "切换 Google 账号" : "登录 Google 账号"}
            onClick={(e) => {
              if (e.target === e.currentTarget) handleCancelClose();
            }}
          >
            <div class="acct-auth-card" ref={cardRef} tabindex={-1}>
              <header class="acct-auth-head">
                <div class="acct-auth-title-wrap">
                  <span class="acct-auth-icon">
                    <LogIn size={16} />
                  </span>
                  <div>
                    <h3>{isSwitchingAccount() ? "切换 Google 账号" : "登录 Google 账号"}</h3>
                    <p class="acct-auth-sub">
                      目标主机：{props.hostLabel || host()}
                      <Show when={props.currentEmail || props.currentAccountName}>
                        {`（当前：${props.currentEmail || props.currentAccountName}）`}
                      </Show>
                    </p>
                  </div>
                </div>
                <button
                  type="button"
                  class="acct-auth-close"
                  aria-label="关闭"
                  onClick={handleCancelClose}
                >
                  <X size={16} />
                </button>
              </header>

              <div class="acct-auth-body">
                <Show when={starting()}>
                  <div class="acct-auth-loading">
                    <Loader2 size={16} class="acct-auth-spin" />
                    <span>正在向语言服务请求 Google 登录链接…</span>
                  </div>
                </Show>

                <Show when={!starting() && authUrl()}>
                  {(url) => (
                    <>
                      <div class="acct-auth-step-box">
                        <div class="acct-auth-step-title">
                          第 1 步：在浏览器中完成 Google 账号授权
                        </div>
                        <p class="acct-auth-step-desc">
                          已尝试自动拉起系统默认浏览器。如果未弹出，或希望在其他浏览器 / 配置文件中登录，请点击下方按钮打开或复制链接。
                        </p>
                        <div class="acct-auth-url-actions">
                          <button
                            type="button"
                            class="acct-auth-btn primary"
                            onClick={() => {
                              void invoke("open_account_login_browser", { host: host() }).catch(
                                (err) => setError(err instanceof Error ? err.message : String(err)),
                              );
                            }}
                          >
                            <ExternalLink size={14} />
                            <span>打开 Google 登录页</span>
                          </button>
                          <button
                            type="button"
                            class="acct-auth-btn"
                            onClick={() => void handleCopyUrl()}
                          >
                            <Show when={copiedUrl()} fallback={<Copy size={13} />}>
                              <Check size={13} />
                            </Show>
                            <span>{copiedUrl() ? "已复制链接" : "复制登录链接"}</span>
                          </button>
                        </div>
                      </div>

                      <Show
                        when={mode() === "auth_code"}
                        fallback={
                          <div class="acct-auth-waiting-box">
                            <div class="acct-auth-waiting-row">
                              <Loader2 size={14} class="acct-auth-spin" />
                              <span>等待浏览器回调完成，授权成功后将自动关闭此窗口…</span>
                            </div>
                            <button
                              type="button"
                              class="acct-auth-link-btn"
                              disabled={switching()}
                              onClick={() => void switchToCodeMode()}
                            >
                              <KeyRound size={12} />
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
                          <input
                            id="acct-auth-code-input"
                            type="password"
                            autocomplete="off"
                            spellcheck={false}
                            placeholder="粘贴授权码（4/0A...）或完整回调链接"
                            value={codeInput()}
                            onInput={(e) => setCodeInput(e.currentTarget.value)}
                          />
                          <div class="acct-auth-form-actions">
                            <button
                              type="button"
                              class="acct-auth-btn"
                              onClick={handleCancelClose}
                            >
                              取消
                            </button>
                            <button
                              type="submit"
                              class="acct-auth-btn primary"
                              disabled={!codeInput().trim() || submitting()}
                            >
                              <Show when={submitting()}>
                                <Loader2 size={13} class="acct-auth-spin" />
                              </Show>
                              <span>{submitting() ? "正在验证…" : "完成登录"}</span>
                            </button>
                          </div>
                        </form>
                      </Show>
                    </>
                  )}
                </Show>

                <Show when={error()}>
                  {(msg) => (
                    <div class="acct-auth-error" role="alert">
                      <span>{msg()}</span>
                      <Show when={!authUrl() && !starting()}>
                        <button
                          type="button"
                          class="acct-auth-btn"
                          onClick={() => void startFlow(host(), null)}
                        >
                          <RefreshCw size={12} />
                          <span>重试</span>
                        </button>
                      </Show>
                    </div>
                  )}
                </Show>
              </div>
            </div>
          </div>
        </Portal>
      )}
    </Show>
  );
}
