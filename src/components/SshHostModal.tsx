import { invoke } from "@tauri-apps/api/core";
import { Check, Copy, KeyRound, Lock, Server, X } from "lucide-solid";
import { Show, createEffect, createSignal } from "solid-js";
import type { AuthMethod, Host, SshHostInput } from "../types";

function isBackdropClick(e: MouseEvent & { currentTarget: HTMLDialogElement }): boolean {
  if (e.target !== e.currentTarget) return false;
  const rect = e.currentTarget.getBoundingClientRect();
  if (rect.width === 0 && rect.height === 0) return true;
  return (
    e.clientX < rect.left ||
    e.clientX > rect.right ||
    e.clientY < rect.top ||
    e.clientY > rect.bottom
  );
}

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
  const [privateKeyPath, setPrivateKeyPath] = createSignal("");
  const [passphrase, setPassphrase] = createSignal("");
  const [appPublicKey, setAppPublicKey] = createSignal("");
  const [loadingKey, setLoadingKey] = createSignal(false);
  const [copied, setCopied] = createSignal(false);
  const [saving, setSaving] = createSignal(false);
  const [error, setError] = createSignal("");

  const isEdit = () => !!props.editingHost;

  async function loadPublicKey() {
    setLoadingKey(true);
    try {
      const key = await invoke<string>("app_ssh_public_key");
      setAppPublicKey(key.trim());
    } catch (err) {
      setError(`读取软件公钥失败：${String(err)}`);
    } finally {
      setLoadingKey(false);
    }
  }

  createEffect(() => {
    if (!props.open) return;
    const host = props.editingHost;
    setAlias(host?.alias ?? "");
    setHostname(host?.hostname ?? "");
    setPort(String(host?.port ?? 22));
    setUser(host?.user ?? "root");
    setAuthMethod((host?.authMethod ?? "appKey") as AuthMethod);
    setPassword("");
    setPrivateKeyPath(host?.privateKeyPath ?? "");
    setPassphrase("");
    setError("");
    setCopied(false);
    void loadPublicKey();
  });

  async function copyPublicKey() {
    const key = appPublicKey();
    if (!key) return;
    try {
      await navigator.clipboard?.writeText(key);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      setError("无法写入剪贴板，请手动选中复制。");
    }
  }

  function validate(): string | null {
    const trimmedAlias = alias().trim();
    if (!trimmedAlias) return "请输入主机别名。";
    if (trimmedAlias.toLowerCase() === "local") return "别名不能使用保留名称 “local”。";
    if (trimmedAlias.toLowerCase().startsWith("wsl:")) return "别名不能以 “wsl:” 开头。";
    if (/\s/.test(trimmedAlias)) return "别名中不能包含空格。";
    const prevAlias = props.editingHost?.alias;
    if (trimmedAlias !== prevAlias && props.existingAliases.includes(trimmedAlias)) {
      return `别名 “${trimmedAlias}” 已存在，请使用其他名称。`;
    }
    if (!hostname().trim()) return "请输入主机地址（IP 或域名）。";
    const parsedPort = Number(port().trim());
    if (!Number.isInteger(parsedPort) || parsedPort < 1 || parsedPort > 65535) {
      return "端口必须是 1 到 65535 之间的整数。";
    }
    if (!user().trim()) return "请输入 SSH 用户名。";
    if (authMethod() === "password" && !password() && !(isEdit() && props.editingHost?.hasPassword)) {
      return "请输入 SSH 登录密码。";
    }
    if (authMethod() === "privateKey" && !privateKeyPath().trim()) {
      return "请输入私钥文件绝对路径。";
    }
    return null;
  }

  async function handleSubmit(event: SubmitEvent) {
    event.preventDefault();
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
        ref={(el) => queueMicrotask(() => { if (!el.open) el.showModal(); })}
        aria-labelledby="ssh-host-modal-title"
        onClick={(e) => {
          if (!saving() && isBackdropClick(e)) props.onClose();
        }}
        onCancel={(event) => {
          event.preventDefault();
          if (!saving()) props.onClose();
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
              title="关闭"
              aria-label="关闭"
              disabled={saving()}
              onClick={props.onClose}
            >
              <X size={18} />
            </button>
          </div>

          <h2 id="ssh-host-modal-title">{isEdit() ? "编辑 SSH 主机" : "添加 SSH 主机"}</h2>
          <p class="ssh-modal-subtitle">
            主机配置与凭据由 Antigravity 独立保管，完全不依赖本机 <code>~/.ssh</code>。
          </p>

          <div class="ssh-form-grid">
            <div class="form-field">
              <label for="ssh-alias">别名</label>
              <input
                id="ssh-alias"
                autofocus
                placeholder="例如：dev-server"
                value={alias()}
                onInput={(e) => setAlias(e.currentTarget.value)}
              />
            </div>

            <div class="form-row-two">
              <div class="form-field flex-2">
                <label for="ssh-hostname">主机地址</label>
                <input
                  id="ssh-hostname"
                  placeholder="IP 或域名，例如 192.168.1.10"
                  value={hostname()}
                  onInput={(e) => setHostname(e.currentTarget.value)}
                />
              </div>
              <div class="form-field flex-1">
                <label for="ssh-port">端口</label>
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
              <label for="ssh-user">用户名</label>
              <input
                id="ssh-user"
                placeholder="例如：root 或 ubuntu"
                value={user()}
                onInput={(e) => setUser(e.currentTarget.value)}
              />
            </div>

            <div class="form-field">
              <label>认证方式</label>
              <div class="auth-segment" role="radiogroup" aria-label="认证方式">
                <button
                  type="button"
                  role="radio"
                  aria-checked={authMethod() === "appKey"}
                  class="auth-seg-btn"
                  classList={{ active: authMethod() === "appKey" }}
                  onClick={() => setAuthMethod("appKey")}
                >
                  <KeyRound size={13} />
                  软件专属密钥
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
                  密码登录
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
                  自定义私钥
                </button>
              </div>
            </div>

            <Show when={authMethod() === "appKey"}>
              <div class="appkey-box">
                <div class="appkey-head">
                  <span>软件专属 Ed25519 公钥</span>
                  <button
                    type="button"
                    class="secondary compact"
                    disabled={!appPublicKey()}
                    onClick={() => void copyPublicKey()}
                  >
                    <Show when={copied()} fallback={<><Copy size={12} /> 复制公钥</>}>
                      <Check size={12} /> 已复制
                    </Show>
                  </button>
                </div>
                <pre class="pubkey-code">{loadingKey() ? "正在读取公钥…" : appPublicKey() || "暂无公钥"}</pre>
                <p class="appkey-tip">
                  请将上方公钥追加到远端主机的 <code>~/.ssh/authorized_keys</code> 中即可免密登录。
                </p>
              </div>
            </Show>

            <Show when={authMethod() === "password"}>
              <div class="form-field">
                <label for="ssh-password">SSH 密码</label>
                <input
                  id="ssh-password"
                  type="password"
                  autocomplete="new-password"
                  placeholder={isEdit() && props.editingHost?.hasPassword ? "留空则保留已保存密码" : "输入 SSH 登录密码"}
                  value={password()}
                  onInput={(e) => setPassword(e.currentTarget.value)}
                />
              </div>
            </Show>

            <Show when={authMethod() === "privateKey"}>
              <div class="form-field">
                <label for="ssh-key-path">私钥文件路径</label>
                <input
                  id="ssh-key-path"
                  placeholder="例如：/path/to/id_ed25519"
                  value={privateKeyPath()}
                  onInput={(e) => setPrivateKeyPath(e.currentTarget.value)}
                />
              </div>
              <div class="form-field">
                <label for="ssh-passphrase">私钥密码短语（可选）</label>
                <input
                  id="ssh-passphrase"
                  type="password"
                  autocomplete="new-password"
                  placeholder={
                    isEdit() && props.editingHost?.hasPassphrase
                      ? "留空则保留已保存密码短语"
                      : "如果私钥未设置密码可留空"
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
            <button type="button" class="secondary" disabled={saving()} onClick={props.onClose}>
              取消
            </button>
            <button type="submit" class="primary" disabled={saving()}>
              {saving() ? "正在保存…" : isEdit() ? "保存修改" : "添加主机"}
            </button>
          </div>
        </form>
      </dialog>
    </Show>
  );
}
