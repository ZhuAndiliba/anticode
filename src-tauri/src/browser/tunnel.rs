//! Zero-pollution `mcp_config.json` registration & 3-layer cleanup, WSL2 NAT
//! firewall-free reverse TCP multiplexer bridge, and `russh` bidirectional port forwarding.
//!
//! Aligned with Phase 0 live verification (`#12`):
//! - LS >= 2.42 (including 2.43.0) reads `~/.gemini/config/mcp_config.json` (not `<app_data_dir>`).
//! - Pure `http://127.0.0.1:<port>/mcp` over Streamable HTTP is natively supported.
//! - `${env:...}` is NOT expanded by LS 2.43.0, so a per-session random 256-bit Bearer Token
//!   is written with Unix `0600` permissions, hot-reloaded via `RefreshMcpServers`, and removed
//!   strictly by token match on disconnect / exit / crash recovery.

use crate::{
    approval_policy::BROWSER_MCP_SERVER_NAME,
    diagnostics,
    files::run_remote_shell,
    remote::Remote,
    ssh::{self, ResolvedTarget, TargetTransport, hidden_command},
};
use anyhow::{Context, Result, anyhow, bail};
use russh::client;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    fmt::Write as _,
    path::{Path, PathBuf},
    process::Stdio,
    sync::Arc,
    time::Duration,
};
use tokio::{
    fs,
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    net::{TcpListener, TcpStream},
    process::Child,
    sync::{Mutex, mpsc, watch},
    task::JoinHandle,
    time::timeout,
};
use uuid::Uuid;

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BrowserPortForwardResult {
    pub remote_port: u16,
    pub local_port: u16,
    pub local_url: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub host: Option<String>,
    pub kind: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ManagedMcpLease {
    host: String,
    config_path: String,
    token_hash: String,
    pid: u32,
    created_at_ms: u64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ManagedRuleLease {
    host: String,
    pid: u32,
    created_at_ms: u64,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ManagedMcpLeaseFile {
    #[serde(default)]
    leases: Vec<ManagedMcpLease>,
    #[serde(default)]
    reply_suggestion_leases: Vec<ManagedRuleLease>,
}

struct ActiveMcpBinding {
    host_alias: String,
    target: ResolvedTarget,
    data_dir: String,
    config_rel_path: String,
    token: String,
    forwarded_port: Option<u16>,
    ssh_reverse: Option<(String, u16, u16, Arc<client::Handle<ssh::VerifyHost>>)>,
    wsl_bridge: Option<WslReverseBridge>,
}

pub type ForwardedPortHook = Arc<dyn Fn(u16, bool) + Send + Sync>;

struct ActiveSshForward {
    view: BrowserPortForwardResult,
    stop_tx: watch::Sender<bool>,
    task: JoinHandle<()>,
}

/// Python3 multiplexed TCP bridge run inside WSL2 (NAT mode) over `wsl.exe` stdin/stdout.
/// Listens on `127.0.0.1:0` inside WSL2 and tunnels connections to Windows host MCP without
/// touching Windows Defender Firewall or requiring admin privileges.
///
/// Binary framing on stdin/stdout: `[u8 op][u32 BE conn_id][u32 BE len][payload]`
///   op = 1: OPEN (WSL -> Host)
///   op = 2: DATA (Bidirectional)
///   op = 3: CLOSE (Bidirectional)
const WSL_TCP_MUX_BRIDGE_PY: &str = r#"
import os, socket, struct, sys, threading

srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
srv.bind(("127.0.0.1", 0))
srv.listen(32)
port = srv.getsockname()[1]

out_lock = threading.Lock()
conns = {}
conns_lock = threading.Lock()
next_id = 1

def send_frame(op, cid, data=b""):
    hdr = struct.pack("!BII", op, cid, len(data))
    with out_lock:
        os.write(1, hdr + data)

# Announce assigned loopback port as a single line before switching stdout to binary framing.
os.write(1, f"AGD_WSL_BRIDGE_PORT:{port}\n".encode("ascii"))

def pump_sock(cid, sock):
    try:
        while True:
            chunk = sock.recv(16384)
            if not chunk:
                break
            send_frame(2, cid, chunk)
    except Exception:
        pass
    finally:
        with conns_lock:
            conns.pop(cid, None)
        try:
            sock.close()
        except Exception:
            pass
        try:
            send_frame(3, cid, b"")
        except Exception:
            pass

def accept_loop():
    global next_id
    while True:
        try:
            c, _ = srv.accept()
        except Exception:
            break
        with conns_lock:
            cid = next_id
            next_id += 1
            conns[cid] = c
        send_frame(1, cid, b"")
        threading.Thread(target=pump_sock, args=(cid, c), daemon=True).start()

threading.Thread(target=accept_loop, daemon=True).start()

def read_exact(n):
    buf = bytearray()
    while len(buf) < n:
        chunk = os.read(0, n - len(buf))
        if not chunk:
            return None
        buf.extend(chunk)
    return bytes(buf)

try:
    while True:
        hdr = read_exact(9)
        if hdr is None:
            break
        op, cid, length = struct.unpack("!BII", hdr)
        payload = read_exact(length) if length > 0 else b""
        if payload is None:
            break
        with conns_lock:
            sock = conns.get(cid)
        if op == 2 and sock is not None:
            try:
                sock.sendall(payload)
            except Exception:
                with conns_lock:
                    conns.pop(cid, None)
                try:
                    sock.close()
                except Exception:
                    pass
        elif op == 3 and sock is not None:
            with conns_lock:
                conns.pop(cid, None)
            try:
                sock.close()
            except Exception:
                pass
finally:
    srv.close()
"#;

struct WslReverseBridge {
    wsl_port: u16,
    child: Mutex<Option<Child>>,
    pump_task: JoinHandle<()>,
}

impl WslReverseBridge {
    async fn start(distro: &str, local_mcp_port: u16) -> Result<Self> {
        let mut cmd = hidden_command("wsl.exe");
        cmd.args(["-d", distro, "--exec", "python3", "-u", "-c", WSL_TCP_MUX_BRIDGE_PY])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(true);
        let mut child = cmd
            .spawn()
            .with_context(|| format!("Spawning WSL2 NAT MCP bridge in '{distro}'"))?;
        crate::process_job::assign_child(&child);

        let mut stdin = child.stdin.take().context("WSL bridge missing stdin")?;
        let stdout = child.stdout.take().context("WSL bridge missing stdout")?;
        let mut reader = BufReader::new(stdout);
        let mut first_line = String::new();
        timeout(Duration::from_secs(8), reader.read_line(&mut first_line))
            .await
            .context("Timed out waiting for WSL2 MCP bridge port")??;
        let wsl_port: u16 = first_line
            .trim()
            .strip_prefix("AGD_WSL_BRIDGE_PORT:")
            .and_then(|s| s.parse().ok())
            .with_context(|| format!("Unexpected WSL2 bridge banner: '{}'", first_line.trim()))?;

        let (to_wsl_tx, mut to_wsl_rx) = mpsc::unbounded_channel::<(u8, u32, Vec<u8>)>();
        let writer_task = tokio::spawn(async move {
            while let Some((op, cid, data)) = to_wsl_rx.recv().await {
                let mut hdr = [0u8; 9];
                hdr[0] = op;
                hdr[1..5].copy_from_slice(&cid.to_be_bytes());
                hdr[5..9].copy_from_slice(&(data.len() as u32).to_be_bytes());
                if stdin.write_all(&hdr).await.is_err()
                    || (!data.is_empty() && stdin.write_all(&data).await.is_err())
                    || stdin.flush().await.is_err()
                {
                    break;
                }
            }
        });

        let pump_task = tokio::spawn(async move {
            let mut conns: HashMap<u32, mpsc::UnboundedSender<Vec<u8>>> = HashMap::new();
            let mut hdr = [0u8; 9];
            loop {
                if reader.read_exact(&mut hdr).await.is_err() {
                    break;
                }
                let op = hdr[0];
                let cid = u32::from_be_bytes([hdr[1], hdr[2], hdr[3], hdr[4]]);
                let len = u32::from_be_bytes([hdr[5], hdr[6], hdr[7], hdr[8]]) as usize;
                let mut payload = vec![0u8; len];
                if len > 0 && reader.read_exact(&mut payload).await.is_err() {
                    break;
                }
                match op {
                    1 => {
                        let tx_up = to_wsl_tx.clone();
                        let (tx_down, mut rx_down) = mpsc::unbounded_channel::<Vec<u8>>();
                        conns.insert(cid, tx_down);
                        tokio::spawn(async move {
                            let Ok(mut stream) =
                                TcpStream::connect(("127.0.0.1", local_mcp_port)).await
                            else {
                                let _ = tx_up.send((3, cid, Vec::new()));
                                return;
                            };
                            let (mut r, mut w) = stream.split();
                            let tx_up_r = tx_up.clone();
                            let r_fut = async move {
                                let mut buf = [0u8; 16 * 1024];
                                loop {
                                    match r.read(&mut buf).await {
                                        Ok(0) | Err(_) => break,
                                        Ok(n) => {
                                            if tx_up_r.send((2, cid, buf[..n].to_vec())).is_err() {
                                                break;
                                            }
                                        }
                                    }
                                }
                            };
                            let w_fut = async move {
                                while let Some(data) = rx_down.recv().await {
                                    if w.write_all(&data).await.is_err() {
                                        break;
                                    }
                                }
                            };
                            tokio::select! {
                                _ = r_fut => {}
                                _ = w_fut => {}
                            }
                            let _ = tx_up.send((3, cid, Vec::new()));
                        });
                    }
                    2 => {
                        if let Some(tx) = conns.get(&cid) {
                            let _ = tx.send(payload);
                        }
                    }
                    3 => {
                        conns.remove(&cid);
                    }
                    _ => {}
                }
            }
            writer_task.abort();
        });

        Ok(Self {
            wsl_port,
            child: Mutex::new(Some(child)),
            pump_task,
        })
    }

    async fn stop(self) {
        self.pump_task.abort();
        if let Some(mut child) = self.child.lock().await.take() {
            let _ = child.kill().await;
            let _ = child.wait().await;
        }
    }
}

fn sha256_hex(input: &str) -> String {
    let digest = Sha256::digest(input.as_bytes());
    let mut out = String::with_capacity(64);
    for b in digest {
        let _ = write!(&mut out, "{b:02x}");
    }
    out
}

/// Determines the `mcp_config.json` path read by the connected LS version.
/// Phase 0 verified: LS >= 2.42 reads `~/.gemini/config/mcp_config.json`.
pub fn resolve_ls_mcp_config_rel_path(ls_version: &str, app_data_dir: &str) -> String {
    let parts: Vec<u64> = ls_version
        .trim()
        .trim_start_matches('v')
        .split('.')
        .filter_map(|p| p.parse::<u64>().ok())
        .collect();
    let is_legacy = parts.len() >= 2 && (parts[0], parts[1]) < (2, 42);
    if is_legacy {
        format!("~/.gemini/{app_data_dir}/mcp_config.json")
    } else {
        "~/.gemini/config/mcp_config.json".to_owned()
    }
}

/// Losslessly merges `"anticode-browser"` into a `mcp_config.json` document, preserving all
/// user-defined MCP servers and unrelated keys.
pub fn merge_managed_browser_mcp_json(
    raw_json: &str,
    effective_port: u16,
    token: &str,
) -> Result<String> {
    let mut root: Value = if raw_json.trim().is_empty() {
        json!({ "mcpServers": {} })
    } else {
        serde_json::from_str(raw_json).context("Invalid existing mcp_config.json")?
    };
    let root_obj = root
        .as_object_mut()
        .context("mcp_config.json root must be a JSON object")?;
    let servers = root_obj
        .entry("mcpServers".to_owned())
        .or_insert_with(|| Value::Object(Map::new()))
        .as_object_mut()
        .context("mcpServers field must be a JSON object")?;

    let url = format!("http://127.0.0.1:{effective_port}/mcp");
    servers.insert(
        BROWSER_MCP_SERVER_NAME.to_owned(),
        json!({
            "url": url,
            "serverUrl": url,
            "headers": {
                "Authorization": format!("Bearer {token}")
            }
        }),
    );

    let mut formatted = serde_json::to_string_pretty(&root)?;
    formatted.push('\n');
    Ok(formatted)
}

/// Managed Antigravity plugin directory name used to inject lightweight browser routing rules
/// while AntiCode is connected (cleaned up automatically on exit / last-lease disconnect).
pub const MANAGED_BROWSER_ROUTING_PLUGIN_NAME: &str = "anticode-browser-routing";
/// Managed Antigravity plugin directory name used to inject `[next-button:TEXT]` reply suggestion
/// rules when the user enables reply suggestions in Auto / Builtin mode (never touches `agy-max`).
pub const MANAGED_REPLY_SUGGESTIONS_PLUGIN_NAME: &str = "anticode-reply-suggestions";

const MANAGED_GEMINI_CONFIG_REL_PATH: &str = "~/.gemini/config/config.json";

#[derive(Clone, Copy)]
struct ManagedRulePluginSpec {
    name: &'static str,
    manifest_json: &'static str,
    rules_md: &'static str,
}

const MANAGED_ROUTING_PLUGIN_MANIFEST_JSON: &str = r#"{
  "name": "anticode-browser-routing",
  "displayName": "AntiCode Browser Routing (Managed)",
  "version": "0.1.0",
  "description": "Managed by AntiCode desktop while running: routes web preview and debugging tasks to the embedded anticode-browser MCP server."
}
"#;

const MANAGED_ROUTING_PLUGIN_RULES_MD: &str = r#"# AntiCode Embedded Browser Routing

> **Activation guard**: This rule applies **ONLY when the `anticode-browser` MCP server is mounted in your active tool list**. If `anticode-browser` tools are not mounted in this session, ignore this rule completely and fall back to your default browser tools.

When `anticode-browser` is available:
- Always prefer `anticode-browser` tools (`browser_navigate`, `browser_state`, `browser_snapshot`, `browser_dom_query`, `browser_console`, `browser_network`, `browser_click`, `browser_type`, `browser_scroll`, `browser_wait`, `browser_screenshot`, `browser_eval`, `browser_tabs`) whenever opening or previewing `localhost` or web pages, inspecting Console errors or Network traffic, querying DOM, or interactively debugging pages.
- `anticode-browser` renders live inside the user's right-hand Browser tab in AntiCode (isolated per chat session). Do **not** delegate to the built-in `browser` subagent to launch a separate standalone Chrome window unless the user explicitly requests an external Chrome window or `anticode-browser` is unavailable.
"#;

const MANAGED_REPLY_SUGGESTIONS_MANIFEST_JSON: &str = r#"{
  "name": "anticode-reply-suggestions",
  "displayName": "AntiCode Reply Suggestions (Managed)",
  "version": "0.1.0",
  "description": "Managed by AntiCode desktop while reply suggestions are enabled: appends concise [next-button:TEXT] follow-up chips to assistant replies."
}
"#;

const MANAGED_REPLY_SUGGESTIONS_RULES_MD: &str = r#"# AntiCode Reply Suggestions

Reply suggestions are enabled in AntiCode. When you finish your turn and hand control back to the user, end your final visible reply with two to four concise follow-up options the user might send next:
- Write in the user's language and voice, short (about 20 Chinese characters or 10 words at most), each a distinct direction (proceed, adjust, verify, or ask).
- Write them once, after a blank line, as plain text on the very last line of your final message, space-separated, each formatted as `[next-button:TEXT]`, with nothing else on that line and nothing after it.
- Example: `[next-button:直接开始改代码] [next-button:先看看影响范围]`
- Never put `[next-button:...]` in interim progress updates, code blocks, tool calls, files, or artifacts; write none while still working, and never mention these tags to the user.
"#;

const BROWSER_ROUTING_PLUGIN_SPEC: ManagedRulePluginSpec = ManagedRulePluginSpec {
    name: MANAGED_BROWSER_ROUTING_PLUGIN_NAME,
    manifest_json: MANAGED_ROUTING_PLUGIN_MANIFEST_JSON,
    rules_md: MANAGED_ROUTING_PLUGIN_RULES_MD,
};

const REPLY_SUGGESTIONS_PLUGIN_SPEC: ManagedRulePluginSpec = ManagedRulePluginSpec {
    name: MANAGED_REPLY_SUGGESTIONS_PLUGIN_NAME,
    manifest_json: MANAGED_REPLY_SUGGESTIONS_MANIFEST_JSON,
    rules_md: MANAGED_REPLY_SUGGESTIONS_RULES_MD,
};

/// Returns `true` when `plugin_id` is an AntiCode desktop host-managed LS rule plugin.
pub fn is_managed_anticode_plugin(plugin_id: &str) -> bool {
    matches!(
        plugin_id,
        MANAGED_BROWSER_ROUTING_PLUGIN_NAME | MANAGED_REPLY_SUGGESTIONS_PLUGIN_NAME
    )
}

/// Decides whether AntiCode should keep the managed `[next-button:TEXT]` rule plugin active
/// for the given settings (`show_reply_suggestions = true` and source != `"native"`).
pub fn should_enable_managed_reply_suggestions(
    show_reply_suggestions: bool,
    reply_suggestion_source: &str,
) -> bool {
    show_reply_suggestions && !reply_suggestion_source.trim().eq_ignore_ascii_case("native")
}

const REMOTE_REMOVE_MANAGED_PLUGIN_SCRIPT: &str = r#"
set -e
name="$1"
case "$name" in
  anticode-browser-routing|anticode-reply-suggestions) ;;
  *) exit 1 ;;
esac
dir="$HOME/.gemini/config/plugins/$name"
if [ -L "$dir" ]; then
  rm -f -- "$dir"
elif [ -d "$dir" ]; then
  rm -rf -- "$dir"
fi
"#;

/// Losslessly enables or disables a specific managed plugin inside `~/.gemini/config/config.json`,
/// preserving all other plugins, sidecars, userSettings, and arbitrary keys.
/// Refuses to overwrite malformed JSON.
pub fn merge_managed_plugin_config_json(
    raw_json: &str,
    plugin_name: &str,
    enabled: bool,
) -> Result<String> {
    let mut root: Value = if raw_json.trim().is_empty() {
        json!({ "plugins": {} })
    } else {
        serde_json::from_str(raw_json).context("Invalid existing ~/.gemini/config/config.json")?
    };
    let root_obj = root
        .as_object_mut()
        .context("~/.gemini/config/config.json root must be a JSON object")?;
    let plugins = root_obj
        .entry("plugins".to_owned())
        .or_insert_with(|| Value::Object(Map::new()))
        .as_object_mut()
        .context("plugins field in ~/.gemini/config/config.json must be a JSON object")?;

    match plugins.get_mut(plugin_name) {
        Some(Value::Object(entry)) => {
            entry.insert("enabled".to_owned(), Value::Bool(enabled));
        }
        _ => {
            plugins.insert(plugin_name.to_owned(), json!({ "enabled": enabled }));
        }
    }

    let mut formatted = serde_json::to_string_pretty(&root)?;
    formatted.push('\n');
    Ok(formatted)
}

/// Losslessly removes a specific managed plugin from `~/.gemini/config/config.json`,
/// preserving all other plugins, sidecars, userSettings, and arbitrary keys.
/// Returns `Ok(None)` when the file is empty or does not contain the entry; returns `Err` on
/// malformed JSON so corrupted user configs are never overwritten.
pub fn remove_managed_plugin_config_json(
    raw_json: &str,
    plugin_name: &str,
) -> Result<Option<String>> {
    if raw_json.trim().is_empty() {
        return Ok(None);
    }
    let mut root: Value =
        serde_json::from_str(raw_json).context("Invalid ~/.gemini/config/config.json")?;
    let Some(plugins) = root.get_mut("plugins").and_then(Value::as_object_mut) else {
        return Ok(None);
    };
    if plugins.remove(plugin_name).is_none() {
        return Ok(None);
    }
    let mut formatted = serde_json::to_string_pretty(&root)?;
    formatted.push('\n');
    Ok(Some(formatted))
}

/// Losslessly enables or disables `"anticode-browser-routing"` inside `~/.gemini/config/config.json`.
pub fn merge_managed_browser_plugin_config_json(raw_json: &str, enabled: bool) -> Result<String> {
    merge_managed_plugin_config_json(raw_json, MANAGED_BROWSER_ROUTING_PLUGIN_NAME, enabled)
}

/// Losslessly removes `"anticode-browser-routing"` from `~/.gemini/config/config.json`.
pub fn remove_managed_browser_plugin_config_json(raw_json: &str) -> Result<Option<String>> {
    remove_managed_plugin_config_json(raw_json, MANAGED_BROWSER_ROUTING_PLUGIN_NAME)
}

#[cfg(unix)]
fn is_lease_pid_alive(pid: u32) -> bool {
    if pid <= 1 {
        return false;
    }
    let rc = unsafe { libc::kill(pid as libc::pid_t, 0) };
    if rc == 0 {
        return true;
    }
    std::io::Error::last_os_error().raw_os_error() != Some(libc::ESRCH)
}

#[cfg(not(unix))]
fn is_lease_pid_alive(_pid: u32) -> bool {
    false
}

async fn install_managed_rule_plugin_in_home(
    home: &Path,
    spec: &ManagedRulePluginSpec,
) -> Result<()> {
    let config_root = home.join(".gemini").join("config");
    let plugin_dir = config_root.join("plugins").join(spec.name);
    let rules_dir = plugin_dir.join("rules");
    fs::create_dir_all(&rules_dir).await?;

    write_local_atomic(&plugin_dir.join("plugin.json"), spec.manifest_json).await?;
    write_local_atomic(&rules_dir.join("AGENTS.md"), spec.rules_md).await?;

    let config_path = config_root.join("config.json");
    let raw = match fs::read_to_string(&config_path).await {
        Ok(text) => text,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => String::new(),
        Err(err) => {
            return Err(err).with_context(|| format!("Reading {}", config_path.display()));
        }
    };
    let merged = merge_managed_plugin_config_json(&raw, spec.name, true)?;
    write_local_atomic(&config_path, &merged).await?;
    Ok(())
}

async fn remove_managed_rule_plugin_in_home(home: &Path, plugin_name: &str) -> Result<()> {
    let config_root = home.join(".gemini").join("config");
    let config_path = config_root.join("config.json");
    match fs::read_to_string(&config_path).await {
        Ok(raw) => {
            if let Some(cleaned) = remove_managed_plugin_config_json(&raw, plugin_name)? {
                write_local_atomic(&config_path, &cleaned).await?;
            }
        }
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
        Err(err) => {
            return Err(err).with_context(|| format!("Reading {}", config_path.display()));
        }
    }

    let plugin_dir = config_root.join("plugins").join(plugin_name);
    if let Ok(meta) = fs::symlink_metadata(&plugin_dir).await {
        if meta.file_type().is_symlink() || meta.is_file() {
            let _ = fs::remove_file(&plugin_dir).await;
        } else if meta.is_dir() {
            let _ = fs::remove_dir_all(&plugin_dir).await;
        }
    }
    Ok(())
}

/// Installs the managed `anticode-browser-routing` plugin and enables it in `config.json`
/// inside the provided `home` directory (never touches `GEMINI.md` or any project files).
pub async fn install_managed_routing_plugin_in_home(home: &Path) -> Result<()> {
    install_managed_rule_plugin_in_home(home, &BROWSER_ROUTING_PLUGIN_SPEC).await
}

/// Removes `anticode-browser-routing` from `config.json` (losslessly) and deletes the managed
/// plugin directory inside `home` (never touches `GEMINI.md` or other plugins).
pub async fn remove_managed_routing_plugin_in_home(home: &Path) -> Result<()> {
    remove_managed_rule_plugin_in_home(home, MANAGED_BROWSER_ROUTING_PLUGIN_NAME).await
}

/// Installs the managed `anticode-reply-suggestions` plugin and enables it in `config.json`
/// inside the provided `home` directory (never touches `GEMINI.md` or `agy-max`).
pub async fn install_managed_reply_suggestions_plugin_in_home(home: &Path) -> Result<()> {
    install_managed_rule_plugin_in_home(home, &REPLY_SUGGESTIONS_PLUGIN_SPEC).await
}

/// Removes `anticode-reply-suggestions` from `config.json` (losslessly) and deletes the managed
/// plugin directory inside `home` (never touches `GEMINI.md` or other plugins).
pub async fn remove_managed_reply_suggestions_plugin_in_home(home: &Path) -> Result<()> {
    remove_managed_rule_plugin_in_home(home, MANAGED_REPLY_SUGGESTIONS_PLUGIN_NAME).await
}

async fn install_managed_rule_plugin_for_target(
    target: &ResolvedTarget,
    data_dir: &str,
    spec: &ManagedRulePluginSpec,
) -> Result<()> {
    if matches!(target.transport, TargetTransport::Local) {
        let home = std::env::home_dir().context("Could not find home directory")?;
        return install_managed_rule_plugin_in_home(&home, spec).await;
    }

    let manifest_rel = format!("~/.gemini/config/plugins/{}/plugin.json", spec.name);
    let rules_rel = format!("~/.gemini/config/plugins/{}/rules/AGENTS.md", spec.name);
    diagnostics::write_customization_file(target, data_dir, &manifest_rel, spec.manifest_json)
        .await?;
    diagnostics::write_customization_file(target, data_dir, &rules_rel, spec.rules_md).await?;

    let raw_config = match diagnostics::read_customization_file(
        target,
        data_dir,
        MANAGED_GEMINI_CONFIG_REL_PATH,
    )
    .await
    {
        Ok(text) => text,
        Err(err) if err.to_string().contains("does not exist") => String::new(),
        Err(err) => return Err(err),
    };
    let merged = merge_managed_plugin_config_json(&raw_config, spec.name, true)?;
    diagnostics::write_customization_file(target, data_dir, MANAGED_GEMINI_CONFIG_REL_PATH, &merged)
        .await?;
    Ok(())
}

async fn remove_managed_rule_plugin_for_target(
    target: &ResolvedTarget,
    data_dir: &str,
    plugin_name: &str,
) -> Result<()> {
    if matches!(target.transport, TargetTransport::Local) {
        let home = std::env::home_dir().context("Could not find home directory")?;
        return remove_managed_rule_plugin_in_home(&home, plugin_name).await;
    }

    match diagnostics::read_customization_file(target, data_dir, MANAGED_GEMINI_CONFIG_REL_PATH)
        .await
    {
        Ok(raw) => {
            if let Some(cleaned) = remove_managed_plugin_config_json(&raw, plugin_name)? {
                let _ = diagnostics::write_customization_file(
                    target,
                    data_dir,
                    MANAGED_GEMINI_CONFIG_REL_PATH,
                    &cleaned,
                )
                .await;
            }
        }
        Err(err) if err.to_string().contains("does not exist") => {}
        Err(err) => return Err(err),
    }

    let _ = run_remote_shell(
        &target.transport,
        REMOTE_REMOVE_MANAGED_PLUGIN_SCRIPT,
        &[plugin_name],
        None,
        Duration::from_secs(6),
    )
    .await;
    Ok(())
}

async fn install_managed_routing_plugin_for_target(
    target: &ResolvedTarget,
    data_dir: &str,
) -> Result<()> {
    install_managed_rule_plugin_for_target(target, data_dir, &BROWSER_ROUTING_PLUGIN_SPEC).await
}

async fn remove_managed_routing_plugin_for_target(
    target: &ResolvedTarget,
    data_dir: &str,
) -> Result<()> {
    remove_managed_rule_plugin_for_target(target, data_dir, MANAGED_BROWSER_ROUTING_PLUGIN_NAME)
        .await
}

/// Removes `"anticode-browser"` from `mcp_config.json` ONLY when its Bearer token matches
/// `expected_token` (or `expected_token_hash`), preventing concurrent clients on the same
/// SSH server from clobbering each other's active browser MCP session.
pub fn remove_managed_browser_mcp_json_by_token(
    raw_json: &str,
    expected_token: Option<&str>,
    expected_token_hash: Option<&str>,
) -> Result<Option<String>> {
    if raw_json.trim().is_empty() {
        return Ok(None);
    }
    let mut root: Value = serde_json::from_str(raw_json).context("Invalid mcp_config.json")?;
    let Some(servers) = root.get_mut("mcpServers").and_then(Value::as_object_mut) else {
        return Ok(None);
    };
    let Some(entry) = servers.get(BROWSER_MCP_SERVER_NAME) else {
        return Ok(None);
    };
    let auth = entry
        .pointer("/headers/Authorization")
        .and_then(Value::as_str)
        .unwrap_or("");
    let entry_token = auth.strip_prefix("Bearer ").unwrap_or("");
    let matches = match (expected_token, expected_token_hash) {
        (Some(tok), _) => entry_token == tok,
        (None, Some(hash)) => !entry_token.is_empty() && sha256_hex(entry_token) == hash,
        (None, None) => false,
    };
    if !matches {
        return Ok(None);
    }
    servers.remove(BROWSER_MCP_SERVER_NAME);
    let mut formatted = serde_json::to_string_pretty(&root)?;
    formatted.push('\n');
    Ok(Some(formatted))
}

async fn probe_wsl_mirrored_loopback(distro: &str, local_port: u16) -> bool {
    let script = format!(
        "import socket,sys; s=socket.socket(); s.settimeout(0.3); \
         sys.exit(0 if s.connect_ex(('127.0.0.1',{local_port}))==0 else 1)"
    );
    timeout(
        Duration::from_millis(800),
        hidden_command("wsl.exe")
            .args(["-d", distro, "--exec", "python3", "-c", &script])
            .kill_on_drop(true)
            .status(),
    )
    .await
    .is_ok_and(|res| res.is_ok_and(|st| st.success()))
}

fn upsert_managed_lease(leases: &mut Vec<ManagedMcpLease>, lease: ManagedMcpLease) {
    leases.retain(|l| !(l.host == lease.host && l.pid == lease.pid));
    leases.push(lease);
}

fn remove_managed_lease(leases: &mut Vec<ManagedMcpLease>, host: &str, pid: u32) {
    leases.retain(|l| !(l.host == host && l.pid == pid));
}

fn upsert_managed_rule_lease(leases: &mut Vec<ManagedRuleLease>, lease: ManagedRuleLease) {
    leases.retain(|l| !(l.host == lease.host && l.pid == lease.pid));
    leases.push(lease);
}

fn remove_managed_rule_lease(leases: &mut Vec<ManagedRuleLease>, host: &str, pid: u32) {
    leases.retain(|l| !(l.host == host && l.pid == pid));
}

/// Manages MCP registration/hot-reload/cleanup leases, managed LS rule plugins,
/// plus SSH & WSL2 bidirectional tunnels.
pub struct BrowserTunnelManager {
    config_dir: PathBuf,
    forwarded_port_hook: Option<ForwardedPortHook>,
    /// Serializes `register_mcp_for_host` / `unregister_mcp_for_host` / `unregister_all_mcp`
    /// and managed reply-suggestion rule syncs so concurrent callers cannot race on
    /// `~/.gemini/config/config.json`, open duplicate reverse tunnels, or leave orphan bindings.
    mcp_op_lock: Mutex<()>,
    bindings: Mutex<HashMap<String, ActiveMcpBinding>>,
    reply_suggestion_bindings: Mutex<HashMap<String, (ResolvedTarget, String)>>,
    ssh_forwards: Mutex<HashMap<(String, u16), ActiveSshForward>>,
}

impl BrowserTunnelManager {
    pub fn new(config_dir: PathBuf) -> Self {
        Self {
            config_dir,
            forwarded_port_hook: None,
            mcp_op_lock: Mutex::new(()),
            bindings: Mutex::new(HashMap::new()),
            reply_suggestion_bindings: Mutex::new(HashMap::new()),
            ssh_forwards: Mutex::new(HashMap::new()),
        }
    }

    /// Creates a tunnel manager that notifies the built-in MCP server whenever a WSL2 NAT or
    /// SSH reverse tunnel allocates (`allow = true`) or tears down (`allow = false`) a remote
    /// loopback port, keeping Gate 2 `Host` validation strictly scoped to active tunnels.
    pub fn with_forwarded_port_hook(config_dir: PathBuf, hook: ForwardedPortHook) -> Self {
        Self {
            config_dir,
            forwarded_port_hook: Some(hook),
            mcp_op_lock: Mutex::new(()),
            bindings: Mutex::new(HashMap::new()),
            reply_suggestion_bindings: Mutex::new(HashMap::new()),
            ssh_forwards: Mutex::new(HashMap::new()),
        }
    }

    fn notify_forwarded_port(&self, port: u16, allow: bool) {
        if let Some(ref hook) = self.forwarded_port_hook {
            hook(port, allow);
        }
    }

    fn leases_path(&self) -> PathBuf {
        self.config_dir.join("managed_mcp_leases.json")
    }

    async fn read_leases(&self) -> ManagedMcpLeaseFile {
        match fs::read(self.leases_path()).await {
            Ok(bytes) => serde_json::from_slice(&bytes).unwrap_or_default(),
            Err(_) => ManagedMcpLeaseFile::default(),
        }
    }

    async fn write_leases(&self, file: &ManagedMcpLeaseFile) {
        if let Some(parent) = self.leases_path().parent() {
            let _ = fs::create_dir_all(parent).await;
        }
        let tmp = self
            .leases_path()
            .with_extension(format!("{}.tmp", Uuid::new_v4()));
        if let Ok(bytes) = serde_json::to_vec_pretty(file)
            && fs::write(&tmp, bytes).await.is_ok()
        {
            let _ = fs::rename(&tmp, self.leases_path()).await;
        }
    }

    /// Cleans up stale local `anticode-browser` MCP leases left behind if a previous
    /// AntiCode process was killed abruptly (`SIGKILL` / power loss).
    pub async fn reap_stale_local_leases(&self) {
        self.reap_stale_local_leases_with_home(std::env::home_dir().as_deref(), is_lease_pid_alive)
            .await;
    }

    async fn reap_stale_local_leases_with_home(
        &self,
        home_dir: Option<&Path>,
        pid_alive: impl Fn(u32) -> bool,
    ) {
        let _op_guard = self.mcp_op_lock.lock().await;
        let mut lease_file = self.read_leases().await;
        if lease_file.leases.is_empty() && lease_file.reply_suggestion_leases.is_empty() {
            return;
        }
        let current_pid = std::process::id();
        let mut retained = Vec::new();
        let mut cleaned_stale_local_mcp = false;
        for lease in lease_file.leases.drain(..) {
            if lease.host == ssh::LOCAL_ALIAS && lease.pid != current_pid {
                if pid_alive(lease.pid) {
                    retained.push(lease);
                    continue;
                }
                let expanded = if let Some(rest) = lease.config_path.strip_prefix("~/") {
                    home_dir.map(|h| h.join(rest))
                } else {
                    Some(PathBuf::from(&lease.config_path))
                };
                if let Some(path) = expanded
                    && let Ok(raw) = fs::read_to_string(&path).await
                    && let Ok(Some(next)) = remove_managed_browser_mcp_json_by_token(
                        &raw,
                        None,
                        Some(&lease.token_hash),
                    )
                {
                    let _ = write_local_mcp_0600(&path, &next).await;
                    cleaned_stale_local_mcp = true;
                }
            } else if lease.pid == current_pid {
                retained.push(lease);
            }
        }
        let has_live_local_lease = retained.iter().any(|l| l.host == ssh::LOCAL_ALIAS);
        if cleaned_stale_local_mcp
            && !has_live_local_lease
            && let Some(home) = home_dir
            && let Err(err) = remove_managed_routing_plugin_in_home(home).await
        {
            crate::logging::info(&format!(
                "stale managed browser routing plugin cleanup skipped: {err:#}"
            ));
        }

        let mut retained_reply = Vec::new();
        let mut cleaned_stale_local_reply = false;
        for lease in lease_file.reply_suggestion_leases.drain(..) {
            if lease.host == ssh::LOCAL_ALIAS && lease.pid != current_pid {
                if pid_alive(lease.pid) {
                    retained_reply.push(lease);
                } else {
                    cleaned_stale_local_reply = true;
                }
            } else if lease.pid == current_pid || pid_alive(lease.pid) {
                retained_reply.push(lease);
            }
        }
        let has_live_local_reply = retained_reply.iter().any(|l| l.host == ssh::LOCAL_ALIAS);
        if cleaned_stale_local_reply
            && !has_live_local_reply
            && let Some(home) = home_dir
            && let Err(err) = remove_managed_reply_suggestions_plugin_in_home(home).await
        {
            crate::logging::info(&format!(
                "stale managed reply suggestions plugin cleanup skipped: {err:#}"
            ));
        }

        lease_file.leases = retained;
        lease_file.reply_suggestion_leases = retained_reply;
        self.write_leases(&lease_file).await;
    }

    /// Synchronizes the managed `anticode-reply-suggestions` LS rule plugin for `target`.
    /// Serialized under `mcp_op_lock` so concurrent writes to `~/.gemini/config/config.json`
    /// never race with `anticode-browser-routing`.
    pub async fn sync_reply_suggestions_for_host(
        &self,
        target: &ResolvedTarget,
        data_dir: &str,
        enabled: bool,
    ) -> Result<()> {
        let _op_guard = self.mcp_op_lock.lock().await;
        let host_alias = target.host.alias.clone();
        let current_pid = std::process::id();

        if enabled {
            install_managed_rule_plugin_for_target(target, data_dir, &REPLY_SUGGESTIONS_PLUGIN_SPEC)
                .await?;
            self.reply_suggestion_bindings
                .lock()
                .await
                .insert(host_alias.clone(), (target.clone(), data_dir.to_owned()));
            let now_ms = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_millis() as u64)
                .unwrap_or(0);
            let mut lease_file = self.read_leases().await;
            upsert_managed_rule_lease(
                &mut lease_file.reply_suggestion_leases,
                ManagedRuleLease {
                    host: host_alias,
                    pid: current_pid,
                    created_at_ms: now_ms,
                },
            );
            self.write_leases(&lease_file).await;
        } else {
            self.reply_suggestion_bindings
                .lock()
                .await
                .remove(&host_alias);
            let mut lease_file = self.read_leases().await;
            remove_managed_rule_lease(
                &mut lease_file.reply_suggestion_leases,
                &host_alias,
                current_pid,
            );
            self.write_leases(&lease_file).await;
            remove_managed_rule_plugin_for_target(
                target,
                data_dir,
                MANAGED_REPLY_SUGGESTIONS_PLUGIN_NAME,
            )
            .await?;
        }
        Ok(())
    }

    /// Releases this process's reply-suggestions rule lease for `host_alias`, removing the
    /// managed plugin directory & `config.json` entry only if no live sibling AntiCode PID
    /// still holds a lease on the same host.
    pub async fn cleanup_reply_suggestions_for_host(&self, host_alias: &str) {
        let _op_guard = self.mcp_op_lock.lock().await;
        self.cleanup_reply_suggestions_for_host_locked(host_alias, is_lease_pid_alive)
            .await;
    }

    pub async fn cleanup_all_reply_suggestions(&self) {
        let _op_guard = self.mcp_op_lock.lock().await;
        let hosts: Vec<String> = self
            .reply_suggestion_bindings
            .lock()
            .await
            .keys()
            .cloned()
            .collect();
        for host in hosts {
            self.cleanup_reply_suggestions_for_host_locked(&host, is_lease_pid_alive)
                .await;
        }
    }

    async fn cleanup_reply_suggestions_for_host_locked(
        &self,
        host_alias: &str,
        pid_alive: impl Fn(u32) -> bool,
    ) {
        let Some((target, data_dir)) = self.reply_suggestion_bindings.lock().await.remove(host_alias)
        else {
            return;
        };
        let current_pid = std::process::id();
        let mut lease_file = self.read_leases().await;
        remove_managed_rule_lease(
            &mut lease_file.reply_suggestion_leases,
            host_alias,
            current_pid,
        );
        let has_live_sibling = lease_file
            .reply_suggestion_leases
            .iter()
            .any(|l| l.host == host_alias && l.pid != current_pid && pid_alive(l.pid));
        self.write_leases(&lease_file).await;

        if !has_live_sibling
            && let Err(err) = remove_managed_rule_plugin_for_target(
                &target,
                &data_dir,
                MANAGED_REPLY_SUGGESTIONS_PLUGIN_NAME,
            )
            .await
        {
            crate::logging::info(&format!(
                "managed reply suggestions plugin cleanup skipped for host={host_alias}: {err:#}"
            ));
        }
    }

    /// Registers the host's built-in HTTP MCP server into the connected target's LS
    /// (establishing WSL2 NAT bridge or `russh` reverse forward as needed) and triggers
    /// zero-restart `RefreshMcpServers`.
    pub async fn register_mcp_for_host(
        &self,
        target: &ResolvedTarget,
        remote: &Remote,
        local_mcp_port: u16,
        session_token: &str,
    ) -> Result<()> {
        let _op_guard = self.mcp_op_lock.lock().await;
        let host_alias = target.host.alias.clone();
        // Skip redundant re-registration if already bound to the same token.
        {
            let guard = self.bindings.lock().await;
            if let Some(existing) = guard.get(&host_alias)
                && existing.token == session_token
            {
                return Ok(());
            }
        }
        // Tear down any previous binding for this host first (already holding `mcp_op_lock`).
        self.unregister_mcp_for_host_locked(&host_alias, Some(remote))
            .await;

        let mut ssh_reverse = None;
        let mut wsl_bridge = None;

        let effective_port = match &target.transport {
            TargetTransport::Local => local_mcp_port,
            TargetTransport::Wsl { distro } => {
                if probe_wsl_mirrored_loopback(distro, local_mcp_port).await {
                    local_mcp_port
                } else {
                    let bridge = WslReverseBridge::start(distro, local_mcp_port).await?;
                    let port = bridge.wsl_port;
                    wsl_bridge = Some(bridge);
                    port
                }
            }
            TargetTransport::Ssh(ssh_settings) => {
                let ssh_handle = remote
                    .ssh_handle()
                    .context("SSH host session missing russh handle for reverse MCP tunnel")?;
                let remote_port_u32 = ssh_handle
                    .tcpip_forward("127.0.0.1", 0)
                    .await
                    .map_err(|err| {
                        anyhow!(
                            "远程 SSH 主机拒绝建立反向端口转发（请检查 sshd_config 的 AllowTcpForwarding 设置）：{err}"
                        )
                    })?;
                let remote_port = u16::try_from(remote_port_u32)
                    .context("Remote sshd returned invalid forwarded port")?;
                ssh::global_reverse_forward_registry().register(
                    &ssh_settings.host.hostname,
                    ssh_settings.host.port,
                    remote_port,
                    local_mcp_port,
                );
                ssh_reverse = Some((
                    ssh_settings.host.hostname.clone(),
                    ssh_settings.host.port,
                    remote_port,
                    ssh_handle,
                ));
                remote_port
            }
        };

        let forwarded_port = (effective_port != local_mcp_port).then_some(effective_port);
        if let Some(fp) = forwarded_port {
            self.notify_forwarded_port(fp, true);
        }

        let data_dir = remote.app_data_dir().to_owned();
        let config_rel_path = resolve_ls_mcp_config_rel_path(remote.version(), &data_dir);
        let raw_existing = diagnostics::read_customization_file(target, &data_dir, &config_rel_path)
            .await
            .unwrap_or_else(|_| "{\n  \"mcpServers\": {}\n}\n".to_owned());
        let updated = match merge_managed_browser_mcp_json(&raw_existing, effective_port, session_token) {
            Ok(u) => u,
            Err(err) => {
                if let Some(fp) = forwarded_port {
                    self.notify_forwarded_port(fp, false);
                }
                if let Some((hostname, ssh_port, remote_port, handle)) = ssh_reverse {
                    ssh::global_reverse_forward_registry().unregister(&hostname, ssh_port, remote_port);
                    let _ = handle.cancel_tcpip_forward("127.0.0.1", u32::from(remote_port)).await;
                }
                if let Some(bridge) = wsl_bridge {
                    bridge.stop().await;
                }
                return Err(err);
            }
        };
        let written_path = match diagnostics::write_customization_file(
            target,
            &data_dir,
            &config_rel_path,
            &updated,
        )
        .await
        {
            Ok(p) => p,
            Err(err) => {
                if let Some(fp) = forwarded_port {
                    self.notify_forwarded_port(fp, false);
                }
                if let Some((hostname, ssh_port, remote_port, handle)) = ssh_reverse {
                    ssh::global_reverse_forward_registry().unregister(&hostname, ssh_port, remote_port);
                    let _ = handle.cancel_tcpip_forward("127.0.0.1", u32::from(remote_port)).await;
                }
                if let Some(bridge) = wsl_bridge {
                    bridge.stop().await;
                }
                return Err(err);
            }
        };
        #[cfg(unix)]
        if matches!(target.transport, TargetTransport::Local) {
            use std::os::unix::fs::PermissionsExt;
            let _ = fs::set_permissions(&written_path, std::fs::Permissions::from_mode(0o600)).await;
        }

        // Install the lightweight managed routing rule plugin (`anticode-browser-routing`) before
        // `RefreshMcpServers` so LS discovers both the MCP server and routing rule together.
        if let Err(err) = install_managed_routing_plugin_for_target(target, &data_dir).await {
            crate::logging::info(&format!(
                "managed browser routing plugin install skipped for host={host_alias}: {err:#}"
            ));
        }

        // Trigger zero-restart hot reload (verified in Phase 0).
        let _ = remote
            .unary_with_timeout("RefreshMcpServers", json!({}), Duration::from_secs(6))
            .await;

        let now_ms = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0);
        let mut lease_file = self.read_leases().await;
        upsert_managed_lease(
            &mut lease_file.leases,
            ManagedMcpLease {
                host: host_alias.clone(),
                config_path: config_rel_path.clone(),
                token_hash: sha256_hex(session_token),
                pid: std::process::id(),
                created_at_ms: now_ms,
            },
        );
        self.write_leases(&lease_file).await;

        self.bindings.lock().await.insert(
            host_alias.clone(),
            ActiveMcpBinding {
                host_alias,
                target: target.clone(),
                data_dir,
                config_rel_path,
                token: session_token.to_owned(),
                forwarded_port,
                ssh_reverse,
                wsl_bridge,
            },
        );
        Ok(())
    }

    /// Precisely removes only our session's `"anticode-browser"` MCP entry (token-matched),
    /// cancels any SSH reverse forward / WSL bridge, and triggers `RefreshMcpServers`.
    pub async fn unregister_mcp_for_host(&self, host_alias: &str, remote: Option<&Remote>) {
        let _op_guard = self.mcp_op_lock.lock().await;
        self.unregister_mcp_for_host_locked(host_alias, remote)
            .await;
    }

    async fn unregister_mcp_for_host_locked(&self, host_alias: &str, remote: Option<&Remote>) {
        let Some(binding) = self.bindings.lock().await.remove(host_alias) else {
            return;
        };

        if let Ok(raw) = diagnostics::read_customization_file(
            &binding.target,
            &binding.data_dir,
            &binding.config_rel_path,
        )
        .await
            && let Ok(Some(cleaned)) =
                remove_managed_browser_mcp_json_by_token(&raw, Some(&binding.token), None)
        {
            let _ = diagnostics::write_customization_file(
                &binding.target,
                &binding.data_dir,
                &binding.config_rel_path,
                &cleaned,
            )
            .await;
            // Only remove the managed routing plugin when our token matched (confirming no newer
            // concurrent AntiCode window took over the `anticode-browser` MCP entry).
            if let Err(err) =
                remove_managed_routing_plugin_for_target(&binding.target, &binding.data_dir).await
            {
                crate::logging::info(&format!(
                    "managed browser routing plugin cleanup skipped for host={host_alias}: {err:#}"
                ));
            }
            if let Some(r) = remote {
                let _ = r
                    .unary_with_timeout("RefreshMcpServers", json!({}), Duration::from_secs(3))
                    .await;
            }
        }

        if let Some(fp) = binding.forwarded_port {
            self.notify_forwarded_port(fp, false);
        }
        if let Some((hostname, ssh_port, remote_port, handle)) = binding.ssh_reverse {
            ssh::global_reverse_forward_registry().unregister(&hostname, ssh_port, remote_port);
            let _ = handle
                .cancel_tcpip_forward("127.0.0.1", u32::from(remote_port))
                .await;
        }
        if let Some(bridge) = binding.wsl_bridge {
            bridge.stop().await;
        }

        let mut lease_file = self.read_leases().await;
        remove_managed_lease(&mut lease_file.leases, &binding.host_alias, std::process::id());
        self.write_leases(&lease_file).await;
    }

    pub async fn unregister_all_mcp(&self) {
        {
            let _op_guard = self.mcp_op_lock.lock().await;
            let hosts: Vec<String> = self.bindings.lock().await.keys().cloned().collect();
            for host in hosts {
                self.unregister_mcp_for_host_locked(&host, None).await;
            }
        }
        self.stop_all_ssh_forwards().await;
    }

    // -----------------------------------------------------------------------
    // SSH Forward Port Manager (Local Chrome / System Browser -> Remote localhost:PORT)
    // -----------------------------------------------------------------------

    /// Opens a forward TCP tunnel from host loopback to `127.0.0.1:<remote_port>` on the
    /// SSH host. Prefers binding the exact same local port to keep HMR/OAuth URLs identical,
    /// falling back to an ephemeral port on conflict.
    pub async fn open_ssh_forward(
        &self,
        host_alias: &str,
        remote: &Remote,
        remote_port: u16,
    ) -> Result<BrowserPortForwardResult> {
        if remote_port == 0 {
            bail!("目标端口无效（不能为 0）。");
        }
        let key = (host_alias.to_owned(), remote_port);
        {
            let guard = self.ssh_forwards.lock().await;
            if let Some(existing) = guard.get(&key) {
                return Ok(existing.view.clone());
            }
        }

        let ssh_handle = remote
            .ssh_handle()
            .with_context(|| format!("主机 '{host_alias}' 当前未建立 SSH 连接。"))?;

        // Prefer identical port first; fall back to ephemeral port on conflict.
        let listener = match TcpListener::bind(("127.0.0.1", remote_port)).await {
            Ok(l) => l,
            Err(_) => TcpListener::bind(("127.0.0.1", 0))
                .await
                .context("无法在本地绑定 SSH 正向端口转发监听端口")?,
        };
        let local_port = listener.local_addr()?.port();
        let view = BrowserPortForwardResult {
            remote_port,
            local_port,
            local_url: format!("http://127.0.0.1:{local_port}"),
            host: Some(host_alias.to_owned()),
            kind: "ssh".to_owned(),
        };

        let (stop_tx, mut stop_rx) = watch::channel(false);
        let task = tokio::spawn(async move {
            loop {
                tokio::select! {
                    _ = stop_rx.changed() => {
                        if *stop_rx.borrow() {
                            break;
                        }
                    }
                    accepted = listener.accept() => {
                        let Ok((mut socket, peer)) = accepted else {
                            break;
                        };
                        let session = Arc::clone(&ssh_handle);
                        tokio::spawn(async move {
                            if let Ok(channel) = session
                                .channel_open_direct_tcpip(
                                    "127.0.0.1",
                                    u32::from(remote_port),
                                    peer.ip().to_string(),
                                    u32::from(peer.port()),
                                )
                                .await
                            {
                                let mut stream = channel.into_stream();
                                let _ = tokio::io::copy_bidirectional(&mut socket, &mut stream).await;
                            }
                        });
                    }
                }
            }
        });

        self.ssh_forwards.lock().await.insert(
            key,
            ActiveSshForward {
                view: view.clone(),
                stop_tx,
                task,
            },
        );
        Ok(view)
    }

    pub async fn stop_ssh_forward(&self, host_alias: &str, remote_port: u16) -> bool {
        let key = (host_alias.to_owned(), remote_port);
        if let Some(fwd) = self.ssh_forwards.lock().await.remove(&key) {
            let _ = fwd.stop_tx.send(true);
            fwd.task.abort();
            true
        } else {
            false
        }
    }

    pub async fn stop_host_ssh_forwards(&self, host_alias: &str) {
        let mut guard = self.ssh_forwards.lock().await;
        let keys: Vec<(String, u16)> = guard
            .keys()
            .filter(|(h, _)| h == host_alias)
            .cloned()
            .collect();
        for key in keys {
            if let Some(fwd) = guard.remove(&key) {
                let _ = fwd.stop_tx.send(true);
                fwd.task.abort();
            }
        }
    }

    pub async fn stop_all_ssh_forwards(&self) {
        let mut guard = self.ssh_forwards.lock().await;
        for (_, fwd) in guard.drain() {
            let _ = fwd.stop_tx.send(true);
            fwd.task.abort();
        }
    }

    pub async fn list_ssh_forwards(&self, host_alias: Option<&str>) -> Vec<BrowserPortForwardResult> {
        let guard = self.ssh_forwards.lock().await;
        guard
            .values()
            .filter(|f| host_alias.is_none_or(|h| f.view.host.as_deref() == Some(h)))
            .map(|f| f.view.clone())
            .collect()
    }
}

async fn write_local_atomic(path: &Path, content: &str) -> Result<()> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).await?;
    }
    let tmp = path.with_extension(format!("agd-tmp-{}", Uuid::new_v4()));
    fs::write(&tmp, content.as_bytes()).await?;
    fs::rename(&tmp, path).await?;
    Ok(())
}

async fn write_local_mcp_0600(path: &Path, content: &str) -> Result<()> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).await?;
    }
    let tmp = path.with_extension(format!("agd-tmp-{}", Uuid::new_v4()));
    fs::write(&tmp, content.as_bytes()).await?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o600)).await;
    }
    fs::rename(&tmp, path).await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resolves_ls_mcp_config_path_according_to_phase0_version_rule() {
        assert_eq!(
            resolve_ls_mcp_config_rel_path("2.43.0", "antigravity"),
            "~/.gemini/config/mcp_config.json"
        );
        assert_eq!(
            resolve_ls_mcp_config_rel_path("2.42.0", "antigravity-desktop"),
            "~/.gemini/config/mcp_config.json"
        );
        assert_eq!(
            resolve_ls_mcp_config_rel_path("2.40.1", "antigravity"),
            "~/.gemini/antigravity/mcp_config.json"
        );
    }

    #[test]
    fn lossless_mcp_merge_and_token_matched_removal_protect_concurrent_sessions() {
        let initial = r#"{
  "mcpServers": {
    "user-sqlite": {
      "command": "npx",
      "args": ["-y", "sqlite-mcp"],
      "env": { "MODE": "ro" }
    }
  },
  "extraField": 42
}"#;
        let merged = merge_managed_browser_mcp_json(initial, 54321, "tok-session-A").unwrap();
        let parsed: Value = serde_json::from_str(&merged).unwrap();
        assert_eq!(parsed["extraField"], 42);
        assert_eq!(parsed["mcpServers"]["user-sqlite"]["command"], "npx");
        assert_eq!(
            parsed["mcpServers"]["anticode-browser"]["url"],
            "http://127.0.0.1:54321/mcp"
        );
        assert_eq!(
            parsed["mcpServers"]["anticode-browser"]["serverUrl"],
            "http://127.0.0.1:54321/mcp"
        );
        assert_eq!(
            parsed["mcpServers"]["anticode-browser"]["headers"]["Authorization"],
            "Bearer tok-session-A"
        );

        // Wrong token must NOT remove another active session's entry!
        assert!(
            remove_managed_browser_mcp_json_by_token(&merged, Some("tok-session-B"), None)
                .unwrap()
                .is_none()
        );

        // Matching token removes ONLY anticode-browser and keeps user-sqlite intact.
        let cleaned = remove_managed_browser_mcp_json_by_token(&merged, Some("tok-session-A"), None)
            .unwrap()
            .expect("should clean matching token");
        let parsed2: Value = serde_json::from_str(&cleaned).unwrap();
        assert!(parsed2["mcpServers"]["anticode-browser"].is_null());
        assert_eq!(parsed2["mcpServers"]["user-sqlite"]["command"], "npx");
        assert_eq!(parsed2["extraField"], 42);

        // Hash-based cleanup (for crash lease recovery) also matches accurately.
        let hash = sha256_hex("tok-session-A");
        let cleaned_by_hash =
            remove_managed_browser_mcp_json_by_token(&merged, None, Some(&hash))
                .unwrap()
                .expect("should clean matching token hash");
        let parsed3: Value = serde_json::from_str(&cleaned_by_hash).unwrap();
        assert!(parsed3["mcpServers"]["anticode-browser"].is_null());
    }

    #[test]
    fn lossless_managed_plugin_config_merge_and_remove_preserve_all_fields() {
        let initial = r#"{
  "plugins": {
    "agy-fast": { "enabled": true },
    "agy-max": { "enabled": true },
    "swarm": { "enabled": true }
  },
  "sidecars": {
    "swarm/swarm_board": { "projectId": "abc", "schemaVersion": 1 }
  },
  "userSettings": {
    "themeMode": "THEME_MODE_INHERIT"
  }
}"#;
        let merged = merge_managed_browser_plugin_config_json(initial, true).unwrap();
        let parsed: Value = serde_json::from_str(&merged).unwrap();
        assert_eq!(
            parsed["plugins"][MANAGED_BROWSER_ROUTING_PLUGIN_NAME]["enabled"],
            true
        );
        assert_eq!(parsed["plugins"]["agy-fast"]["enabled"], true);
        assert_eq!(parsed["plugins"]["agy-max"]["enabled"], true);
        assert_eq!(parsed["plugins"]["swarm"]["enabled"], true);
        assert_eq!(parsed["sidecars"]["swarm/swarm_board"]["projectId"], "abc");
        assert_eq!(parsed["userSettings"]["themeMode"], "THEME_MODE_INHERIT");

        // Removal cleans only anticode-browser-routing and keeps every other key untouched.
        let cleaned = remove_managed_browser_plugin_config_json(&merged)
            .unwrap()
            .expect("should remove managed plugin");
        let parsed2: Value = serde_json::from_str(&cleaned).unwrap();
        assert!(parsed2["plugins"][MANAGED_BROWSER_ROUTING_PLUGIN_NAME].is_null());
        assert_eq!(parsed2["plugins"]["agy-fast"]["enabled"], true);
        assert_eq!(parsed2["plugins"]["agy-max"]["enabled"], true);
        assert_eq!(parsed2["plugins"]["swarm"]["enabled"], true);
        assert_eq!(parsed2["sidecars"]["swarm/swarm_board"]["projectId"], "abc");
        assert_eq!(parsed2["userSettings"]["themeMode"], "THEME_MODE_INHERIT");

        // Second removal is a no-op (returns Ok(None)).
        assert!(
            remove_managed_browser_plugin_config_json(&cleaned)
                .unwrap()
                .is_none()
        );

        // Missing/empty config creates minimal valid JSON safely.
        let created = merge_managed_browser_plugin_config_json("", true).unwrap();
        let parsed_created: Value = serde_json::from_str(&created).unwrap();
        assert_eq!(
            parsed_created["plugins"][MANAGED_BROWSER_ROUTING_PLUGIN_NAME]["enabled"],
            true
        );

        // Malformed JSON MUST error rather than clobbering user config.
        assert!(merge_managed_browser_plugin_config_json("{broken json", true).is_err());
        assert!(remove_managed_browser_plugin_config_json("{broken json").is_err());
    }

    #[tokio::test]
    async fn managed_routing_plugin_disk_lifecycle_is_clean_and_never_touches_gemini_md() {
        let home = std::env::temp_dir().join(format!("anticode-plugin-home-{}", Uuid::new_v4()));
        let gemini_dir = home.join(".gemini");
        let config_dir = gemini_dir.join("config");
        fs::create_dir_all(&config_dir).await.unwrap();

        let user_gemini_md = gemini_dir.join("GEMINI.md");
        fs::write(&user_gemini_md, "# User personal rules\n")
            .await
            .unwrap();
        let config_path = config_dir.join("config.json");
        fs::write(
            &config_path,
            r#"{"plugins":{"agy-fast":{"enabled":true}},"userSettings":{"keep":1}}"#,
        )
        .await
        .unwrap();

        install_managed_routing_plugin_in_home(&home).await.unwrap();

        let plugin_dir = config_dir
            .join("plugins")
            .join(MANAGED_BROWSER_ROUTING_PLUGIN_NAME);
        let manifest_raw = fs::read_to_string(plugin_dir.join("plugin.json"))
            .await
            .unwrap();
        let manifest: Value = serde_json::from_str(&manifest_raw).unwrap();
        assert_eq!(manifest["name"], MANAGED_BROWSER_ROUTING_PLUGIN_NAME);
        assert_eq!(manifest["version"], "0.1.0");

        let rules_raw = fs::read_to_string(plugin_dir.join("rules").join("AGENTS.md"))
            .await
            .unwrap();
        assert!(rules_raw.contains("anticode-browser"));
        assert!(rules_raw.contains("browser_navigate"));
        assert!(rules_raw.contains("ONLY when"));

        let cfg_after_install: Value =
            serde_json::from_str(&fs::read_to_string(&config_path).await.unwrap()).unwrap();
        assert_eq!(
            cfg_after_install["plugins"][MANAGED_BROWSER_ROUTING_PLUGIN_NAME]["enabled"],
            true
        );
        assert_eq!(cfg_after_install["plugins"]["agy-fast"]["enabled"], true);
        assert_eq!(cfg_after_install["userSettings"]["keep"], 1);

        // User's GEMINI.md must remain completely untouched.
        assert_eq!(
            fs::read_to_string(&user_gemini_md).await.unwrap(),
            "# User personal rules\n"
        );

        // Cleanup removes both the config entry and the plugin directory completely.
        remove_managed_routing_plugin_in_home(&home).await.unwrap();
        assert!(!plugin_dir.exists());
        let cfg_after_remove: Value =
            serde_json::from_str(&fs::read_to_string(&config_path).await.unwrap()).unwrap();
        assert!(cfg_after_remove["plugins"][MANAGED_BROWSER_ROUTING_PLUGIN_NAME].is_null());
        assert_eq!(cfg_after_remove["plugins"]["agy-fast"]["enabled"], true);
        assert_eq!(cfg_after_remove["userSettings"]["keep"], 1);
        assert_eq!(
            fs::read_to_string(&user_gemini_md).await.unwrap(),
            "# User personal rules\n"
        );

        let _ = fs::remove_dir_all(&home).await;
    }

    #[tokio::test]
    async fn multi_pid_leases_preserve_live_sibling_and_reap_only_dead_pid() {
        let config_dir =
            std::env::temp_dir().join(format!("anticode-lease-cfg-{}", Uuid::new_v4()));
        let home = std::env::temp_dir().join(format!("anticode-lease-home-{}", Uuid::new_v4()));
        let gemini_cfg = home.join(".gemini").join("config");
        fs::create_dir_all(&gemini_cfg).await.unwrap();

        let live_sibling_pid = 424_242u32;
        let dead_sibling_pid = 424_243u32;

        // Upserting leases for two PIDs on the same `local` host must NOT erase each other.
        let mut leases = Vec::new();
        upsert_managed_lease(
            &mut leases,
            ManagedMcpLease {
                host: ssh::LOCAL_ALIAS.to_owned(),
                config_path: "~/.gemini/config/mcp_config.json".to_owned(),
                token_hash: sha256_hex("tok-live"),
                pid: live_sibling_pid,
                created_at_ms: 1,
            },
        );
        upsert_managed_lease(
            &mut leases,
            ManagedMcpLease {
                host: ssh::LOCAL_ALIAS.to_owned(),
                config_path: "~/.gemini/config/mcp_config.json".to_owned(),
                token_hash: sha256_hex("tok-dead"),
                pid: dead_sibling_pid,
                created_at_ms: 2,
            },
        );
        assert_eq!(leases.len(), 2);

        // Install managed plugin + mcp_config containing the crashed dead sibling's token.
        install_managed_routing_plugin_in_home(&home).await.unwrap();
        let mcp_path = gemini_cfg.join("mcp_config.json");
        let mcp_json = merge_managed_browser_mcp_json("", 55111, "tok-dead").unwrap();
        fs::write(&mcp_path, mcp_json).await.unwrap();

        let mgr = BrowserTunnelManager::new(config_dir.clone());
        mgr.write_leases(&ManagedMcpLeaseFile {
            leases,
            reply_suggestion_leases: Vec::new(),
        })
        .await;

        // Reap when `live_sibling_pid` is still alive and `dead_sibling_pid` is dead:
        // dead sibling's MCP entry is cleaned, live sibling's lease is retained, AND the
        // managed routing plugin MUST remain intact for the live sibling!
        mgr.reap_stale_local_leases_with_home(Some(&home), |pid| pid == live_sibling_pid)
            .await;

        let remaining = mgr.read_leases().await;
        assert_eq!(remaining.leases.len(), 1);
        assert_eq!(remaining.leases[0].pid, live_sibling_pid);
        let plugin_dir = gemini_cfg
            .join("plugins")
            .join(MANAGED_BROWSER_ROUTING_PLUGIN_NAME);
        assert!(
            plugin_dir.exists(),
            "live sibling window's managed routing plugin must not be deleted"
        );

        // Now simulate the last sibling crashing as well (re-seeding its token in mcp_config.json):
        let mcp_json_live = merge_managed_browser_mcp_json("", 55112, "tok-live").unwrap();
        fs::write(&mcp_path, mcp_json_live).await.unwrap();
        mgr.reap_stale_local_leases_with_home(Some(&home), |_| false)
            .await;

        let remaining2 = mgr.read_leases().await;
        assert!(remaining2.leases.is_empty());
        assert!(
            !plugin_dir.exists(),
            "managed routing plugin must be cleaned up once no live local leases remain"
        );

        let _ = fs::remove_dir_all(&config_dir).await;
        let _ = fs::remove_dir_all(&home).await;
    }

    #[test]
    fn should_enable_managed_reply_suggestions_respects_toggle_and_source() {
        assert!(should_enable_managed_reply_suggestions(true, "auto"));
        assert!(should_enable_managed_reply_suggestions(true, "builtin"));
        assert!(should_enable_managed_reply_suggestions(true, " AUTO "));
        assert!(!should_enable_managed_reply_suggestions(true, "native"));
        assert!(!should_enable_managed_reply_suggestions(true, " Native "));
        assert!(!should_enable_managed_reply_suggestions(false, "auto"));
        assert!(!should_enable_managed_reply_suggestions(false, "builtin"));
        assert!(is_managed_anticode_plugin(MANAGED_BROWSER_ROUTING_PLUGIN_NAME));
        assert!(is_managed_anticode_plugin(MANAGED_REPLY_SUGGESTIONS_PLUGIN_NAME));
        assert!(!is_managed_anticode_plugin("agy-max"));
    }

    #[tokio::test]
    async fn managed_reply_suggestions_lifecycle_preserves_agy_max_and_sibling_leases() {
        let config_dir =
            std::env::temp_dir().join(format!("anticode-reply-cfg-{}", Uuid::new_v4()));
        let home = std::env::temp_dir().join(format!("anticode-reply-home-{}", Uuid::new_v4()));
        let gemini_cfg = home.join(".gemini").join("config");
        fs::create_dir_all(&gemini_cfg).await.unwrap();

        let config_path = gemini_cfg.join("config.json");
        fs::write(
            &config_path,
            r#"{"plugins":{"agy-max":{"enabled":false},"anticode-browser-routing":{"enabled":true}},"userSettings":{"keep":42}}"#,
        )
        .await
        .unwrap();

        install_managed_reply_suggestions_plugin_in_home(&home)
            .await
            .unwrap();
        let plugin_dir = gemini_cfg
            .join("plugins")
            .join(MANAGED_REPLY_SUGGESTIONS_PLUGIN_NAME);
        let rules = fs::read_to_string(plugin_dir.join("rules").join("AGENTS.md"))
            .await
            .unwrap();
        assert!(rules.contains("[next-button:TEXT]"));

        let cfg_after_install: Value =
            serde_json::from_str(&fs::read_to_string(&config_path).await.unwrap()).unwrap();
        assert_eq!(
            cfg_after_install["plugins"][MANAGED_REPLY_SUGGESTIONS_PLUGIN_NAME]["enabled"],
            true
        );
        assert_eq!(cfg_after_install["plugins"]["agy-max"]["enabled"], false);
        assert_eq!(
            cfg_after_install["plugins"][MANAGED_BROWSER_ROUTING_PLUGIN_NAME]["enabled"],
            true
        );
        assert_eq!(cfg_after_install["userSettings"]["keep"], 42);

        // Multi-PID stale reap: live sibling preserves reply suggestions; dead-only reaps it.
        let live_sibling_pid = 515_151u32;
        let dead_sibling_pid = 515_152u32;
        let mgr = BrowserTunnelManager::new(config_dir.clone());
        mgr.write_leases(&ManagedMcpLeaseFile {
            leases: Vec::new(),
            reply_suggestion_leases: vec![
                ManagedRuleLease {
                    host: ssh::LOCAL_ALIAS.to_owned(),
                    pid: live_sibling_pid,
                    created_at_ms: 1,
                },
                ManagedRuleLease {
                    host: ssh::LOCAL_ALIAS.to_owned(),
                    pid: dead_sibling_pid,
                    created_at_ms: 2,
                },
            ],
        })
        .await;

        mgr.reap_stale_local_leases_with_home(Some(&home), |pid| pid == live_sibling_pid)
            .await;
        assert!(plugin_dir.exists());
        assert_eq!(mgr.read_leases().await.reply_suggestion_leases.len(), 1);

        mgr.reap_stale_local_leases_with_home(Some(&home), |_| false)
            .await;
        assert!(!plugin_dir.exists());
        assert!(mgr.read_leases().await.reply_suggestion_leases.is_empty());

        let cfg_after_remove: Value =
            serde_json::from_str(&fs::read_to_string(&config_path).await.unwrap()).unwrap();
        assert!(cfg_after_remove["plugins"][MANAGED_REPLY_SUGGESTIONS_PLUGIN_NAME].is_null());
        assert_eq!(cfg_after_remove["plugins"]["agy-max"]["enabled"], false);
        assert_eq!(
            cfg_after_remove["plugins"][MANAGED_BROWSER_ROUTING_PLUGIN_NAME]["enabled"],
            true
        );

        let _ = fs::remove_dir_all(&config_dir).await;
        let _ = fs::remove_dir_all(&home).await;
    }
}
