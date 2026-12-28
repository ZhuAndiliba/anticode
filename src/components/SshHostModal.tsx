import { invoke } from "../lib/backend";
import { Check, Copy, FolderOpen, KeyRound, Lock, Server, X } from "lucide-solid";
import { Show, createEffect, createSignal, onCleanup } from "solid-js";
import type { AuthMethod, Host, SshHostInput } from "../types";
import { commonText, sshHostModalText as zh } from "../locales/zh-CN";
import { copyText } from "../lib/clipboard";
import { isNativeDialogAvailable, pickLocalFile } from "../lib/nativeDialog";
import { restoreOverlayFocus } from "../lib/overlayFocus";

export function SshHostModal(props: {
  open: boolean;
  editingHost?: Host | null;
  existingAliases: string[];
  onClose: () => void;
  onSaved: (saved: Host, previousAlias?: string | null) => void | Promise<void>;
}) {
  const [alias, setAlias] = createSignal("");
  const [hostname, setHostname] = createSignal("");
  const [port, setPort] = createSignal("22");
  const [user, setUser] = createSignal("root");
  const [authMethod, setAuthMethod] = createSignal<AuthMethod>("appKey");
  const [password, setPassword] = createSignal("");
  const [clearPassword, setClearPassword] = createSignal(false);
  const [privateKeyPath, setPrivateKeyPath] = createSignal("");
  const [passphrase, setPassphrase] = createSignal("");
  const [appPublicKey, setAppPublicKey] = createSignal("");
  const [loadingKey, setLoadingKey] = createSignal(false);
  const [copied, setCopied] = createSignal(false);
  const [saving, setSaving] = createSignal(false);
  const [browsingKey, setBrowsingKey] = createSignal(false);
  const [error, setError] = createSignal("");
  const nativeDialogAvailable = isNativeDialogAvailable();
  let keyBrowseToken = 0;
  let keyPathInputRef: HTMLInputElement | undefined;
  let keyBrowseBtnRef: HTMLButtonElement | undefined;

  const isEdit = () => !!props.editingHost;

  createEffect(() => {
    if (!props.open) return;
    const trigger = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    onCleanup(() => {
      queueMicrotask(() => {
        if (!props.open) restoreOverlayFocus(trigger);
      });
    });
  });

  async function loadPublicKey() {
    setLoadingKey(true);
    try {
      const key = await invoke<string>("app_ssh_public_key");
      setAppPublicKey(key.trim());
    } catch (err) {
      setError(zh.loadPublicKey(String(err)));
    } finally {
      setLoadingKey(false);
    }
  }

  createEffect(() => {
    const open = props.open;
    const host = props.editingHost;
    keyBrowseToken++;
    setBrowsingKey(false);
    if (!open) return;
    setAlias(host?.alias ?? "");
    setHostname(host?.hostname ?? "");
    setPort(String(host?.port ?? 22));
    setUser(host?.user ?? "root");
    setAuthMethod((host?.authMethod ?? "appKey") as AuthMethod);
    setPassword("");
    setClearPassword(false);
    setPrivateKeyPath(host?.privateKeyPath ?? "");
    setPassphrase("");
    setError("");
    setCopied(false);
    void loadPublicKey();
  });

  async function copyPublicKey() {
    const key = appPublicKey();
    if (!key) return;
    if (await copyText(key)) {
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } else {
      setError(commonText.clipboardWriteFailed);
    }
  }

  async function handleBrowsePrivateKey() {
    if (!nativeDialogAvailable || browsingKey() || saving()) return;
    const token = ++keyBrowseToken;
    setBrowsingKey(true);
    let didPick = false;
    try {
      const picked = await pickLocalFile({
        title: zh.browsePrivateKeyTitle,
        defaultPath: privateKeyPath().trim() || "~/.ssh",
      });
      if (token !== keyBrowseToken || !props.open) return;
      if (picked) {
        didPick = true;
        setPrivateKeyPath(picked);
      }
    } finally {
      if (token === keyBrowseToken) {
        setBrowsingKey(false);
        queueMicrotask(() => {
          if (token !== keyBrowseToken || !props.open) return;
          const el = didPick
            ? keyPathInputRef
            : (keyBrowseBtnRef?.isConnected && !keyBrowseBtnRef.disabled
                ? keyBrowseBtnRef
                : keyPathInputRef);
          if (el?.isConnected && !el.disabled) el.focus();
        });
      }
    }
  }

  function validate(): string | null {
    const trimmedAlias = alias().trim();
    if (!trimmedAlias) return zh.validate;
    if (trimmedAlias.toLowerCase() === "local") return zh.validate2;
    if (trimmedAlias.toLowerCase().startsWith("wsl:")) return zh.validate3;
    if (/\s/.test(trimmedAlias)) return zh.validate4;
    const prevAlias = props.editingHost?.alias;
    if (trimmedAlias !== prevAlias && props.existingAliases.includes(trimmedAlias)) {
      return zh.validate5(trimmedAlias);
    }
    if (!hostname().trim()) return zh.validate6;
    const parsedPort = Number(port().trim());
    if (!Number.isInteger(parsedPort) || parsedPort < 1 || parsedPort > 65535) {
      return zh.validate7;
    }
    if (!user().trim()) return zh.validate8;
    if (authMethod() === "privateKey" && !privateKeyPath().trim()) {
      return zh.validate10;
    }
    return null;
  }

  async function handleSubmit(event: SubmitEvent) {
    event.preventDefault();
    if (saving() || browsingKey()) return;
    const validationError = validate();
    if (validationError) {
      setError(validationError);
      return;
    }

    setSaving(true);
    setError("");
    const method = authMethod();
    const input: SshHostInput = {
      previousAlias: props.editingHost?.alias ?? null,
      alias: alias().trim(),
      hostname: hostname().trim(),
      port: Number(port().trim()),
      user: user().trim(),
      authMethod: method,
      password: method === "password" && password() !== "" ? password() : null,
      clearPassword: method === "password" && clearPassword() && password() === "",
      privateKeyPath: method === "privateKey" ? privateKeyPath().trim() : null,
      passphrase: method === "privateKey" && passphrase() !== "" ? passphrase() : null,
    };

    try {
      const saved = await invoke<Host>("save_ssh_host", { input });
      await props.onSaved(saved, props.editingHost?.alias ?? null);
      props.onClose();
    } catch (err) {
      setError(String(err));
    } finally {
      setSaving(false);
    }
  }

  return (
    <Show when={props.open}>
      <dialog
        class="dialog ssh-host-dialog"
        data-ag-overlay="fullscreen"
        ref={(el) => queueMicrotask(() => { if (!el.open) el.showModal(); })}
        aria-labelledby="ssh-host-modal-title"
        onCancel={(event) => {
          event.preventDefault();
          if (!saving() && !browsingKey()) props.onClose();
        }}
      >
        <form onSubmit={(e) => void handleSubmit(e)}>
          <div class="dialog-top">
            <div class="emblem">
              <Server size={20} />
            </div>
            <button
              type="button"
              class="icon"
              title={commonText.close}
              aria-label={commonText.close}
              disabled={saving() || browsingKey()}
              onClick={() => { if (!saving() && !browsingKey()) props.onClose(); }}
            >
              <X size={18} />
            </button>
          </div>

          <h2 id="ssh-host-modal-title">{isEdit() ? zh.h2 : zh.h22}</h2>
          <p class="ssh-modal-subtitle">
            {zh.sshModalSubtitle}<code>~/.ssh</code>。
          </p>

          <div class="ssh-form-grid">
            <div class="form-field">
              <label for="ssh-alias">{zh.label}</label>
              <input
                id="ssh-alias"
                autofocus
                placeholder={zh.placeholder}
                value={alias()}
                onInput={(e) => setAlias(e.currentTarget.value)}
              />
            </div>

            <div class="form-row-two">
              <div class="form-field flex-2">
                <label for="ssh-hostname">{zh.label2}</label>
                <input
                  id="ssh-hostname"
                  placeholder={zh.placeholder2}
                  value={hostname()}
                  onInput={(e) => setHostname(e.currentTarget.value)}
                />
              </div>
              <div class="form-field flex-1">
                <label for="ssh-port">{zh.label3}</label>
                <input
                  id="ssh-port"
                  type="number"
                  min={1}
                  max={65535}
                  value={port()}
                  onInput={(e) => setPort(e.currentTarget.value)}
                />
              </div>
            </div>

            <div class="form-field">
              <label for="ssh-user">{zh.label4}</label>
              <input
                id="ssh-user"
                placeholder={zh.placeholder3}
                value={user()}
                onInput={(e) => setUser(e.currentTarget.value)}
              />
            </div>

            <div class="form-field">
              <label>{zh.label5}</label>
              <div class="auth-segment" role="radiogroup" aria-label={zh.label5}>
                <button
                  type="button"
                  role="radio"
                  aria-checked={authMethod() === "appKey"}
                  class="auth-seg-btn"
                  classList={{ active: authMethod() === "appKey" }}
                  onClick={() => setAuthMethod("appKey")}
                >
                  <KeyRound size={13} />
                  {zh.authSegBtn}
                </button>
                <button
                  type="button"
                  role="radio"
                  aria-checked={authMethod() === "password"}
                  class="auth-seg-btn"
                  classList={{ active: authMethod() === "password" }}
                  onClick={() => setAuthMethod("password")}
                >
                  <Lock size={13} />
                  {zh.authSegBtn2}
                </button>
                <button
                  type="button"
                  role="radio"
                  aria-checked={authMethod() === "privateKey"}
                  class="auth-seg-btn"
                  classList={{ active: authMethod() === "privateKey" }}
                  onClick={() => setAuthMethod("privateKey")}
                >
                  <KeyRound size={13} />
                  {zh.authSegBtn3}
                </button>
              </div>
            </div>

            <Show when={authMethod() === "appKey"}>
              <div class="appkey-box">
                <div class="appkey-head">
                  <span>{zh.span}</span>
                  <button
                    type="button"
                    class="secondary compact"
                    disabled={!appPublicKey()}
                    onClick={() => void copyPublicKey()}
                  >
                    <Show when={copied()} fallback={<><Copy size={12} />{zh.secondary}</>}>
                      <Check size={12} />{zh.secondary2}
                    </Show>
                  </button>
                </div>
                <pre class="pubkey-code">{loadingKey() ? zh.pubkeyCode : appPublicKey() || zh.pubkeyCode2}</pre>
                <p class="appkey-tip">
                  {zh.appkeyTip}<code>~/.ssh/authorized_keys</code>{zh.appkeyTip2}
                </p>
              </div>
            </Show>

            <Show when={authMethod() === "password"}>
              <div class="form-field">
                <label for="ssh-password">{zh.label6}</label>
                <div class="input-with-browse">
                  <input
                    id="ssh-password"
                    type="password"
                    autocomplete="new-password"
                    placeholder={
                      clearPassword()
                        ? zh.inputCleared
                        : isEdit() && props.editingHost?.hasPassword
                          ? zh.input
                          : zh.input2
                    }
                    value={password()}
                    onInput={(e) => {
                      const val = e.currentTarget.value;
                      setPassword(val);
                      if (val !== "") setClearPassword(false);
                    }}
                  />
                  <Show when={isEdit() && props.editingHost?.hasPassword}>
                    <button
                      type="button"
                      class="secondary compact"
                      disabled={saving()}
                      onClick={() => {
                        const next = !clearPassword();
                        setClearPassword(next);
                        if (next) setPassword("");
                      }}
                    >
                      {clearPassword() ? zh.keepSavedPassword : zh.clearSavedPassword}
                    </button>
                  </Show>
                </div>
                <p class="appkey-tip">{zh.passwordInteractiveHint}</p>
              </div>
            </Show>

            <Show when={authMethod() === "privateKey"}>
              <div class="form-field">
                <label for="ssh-key-path">{zh.label7}</label>
                <div class="input-with-browse">
                  <input
                    ref={(el) => { keyPathInputRef = el; }}
                    id="ssh-key-path"
                    placeholder={zh.placeholder4}
                    value={privateKeyPath()}
                    onInput={(e) => setPrivateKeyPath(e.currentTarget.value)}
                  />
                  <button
                    ref={(el) => { keyBrowseBtnRef = el; }}
                    type="button"
                    class="secondary compact"
                    title={nativeDialogAvailable ? undefined : commonText.browseDesktopOnly}
                    disabled={!nativeDialogAvailable || saving() || browsingKey()}
                    onClick={() => void handleBrowsePrivateKey()}
                  >
                    <FolderOpen size={13} />
                    {commonText.browse}
                  </button>
                </div>
              </div>
              <div class="form-field">
                <label for="ssh-passphrase">{zh.label8}</label>
                <input
                  id="ssh-passphrase"
                  type="password"
                  autocomplete="new-password"
                  placeholder={
                    isEdit() && props.editingHost?.hasPassphrase
                      ? zh.input3
                      : zh.input4
                  }
                  value={passphrase()}
                  onInput={(e) => setPassphrase(e.currentTarget.value)}
                />
              </div>
            </Show>
          </div>

          <Show when={error()}>
            <div class="notice error" role="alert">{error()}</div>
          </Show>

          <div class="dialog-buttons">
            <button
              type="button"
              class="secondary"
              disabled={saving() || browsingKey()}
              onClick={() => { if (!saving() && !browsingKey()) props.onClose(); }}
            >
              {commonText.cancel}
            </button>
            <button type="submit" class="primary" disabled={saving() || browsingKey()}>
              {saving() ? commonText.saving : isEdit() ? zh.primary2 : zh.primary3}
            </button>
          </div>
        </form>
      </dialog>
    </Show>
  );
}
