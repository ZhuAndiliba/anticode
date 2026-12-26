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

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ManagedMcpLeaseFile {
    #[serde(default)]
    leases: Vec<ManagedMcpLease>,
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

/// Manages MCP registration/hot-reload/cleanup leases plus SSH & WSL2 bidirectional tunnels.
pub struct BrowserTunnelManager {
    config_dir: PathBuf,
    forwarded_port_hook: Option<ForwardedPortHook>,
    bindings: Mutex<HashMap<String, ActiveMcpBinding>>,
    ssh_forwards: Mutex<HashMap<(String, u16), ActiveSshForward>>,
}

impl BrowserTunnelManager {
    pub fn new(config_dir: PathBuf) -> Self {
        Self {
            config_dir,
            forwarded_port_hook: None,
            bindings: Mutex::new(HashMap::new()),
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
            bindings: Mutex::new(HashMap::new()),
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
        let mut lease_file = self.read_leases().await;
        if lease_file.leases.is_empty() {
            return;
        }
        let current_pid = std::process::id();
        let mut retained = Vec::new();
        for lease in lease_file.leases.drain(..) {
            if lease.host == ssh::LOCAL_ALIAS && lease.pid != current_pid {
                let expanded = if let Some(rest) = lease.config_path.strip_prefix("~/") {
                    std::env::home_dir().map(|h| h.join(rest))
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
                }
            } else if lease.pid == current_pid {
                retained.push(lease);
            }
        }
        lease_file.leases = retained;
        self.write_leases(&lease_file).await;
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
        // Tear down any previous binding for this host first.
        self.unregister_mcp_for_host(&host_alias, Some(remote)).await;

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

        // Trigger zero-restart hot reload (verified in Phase 0).
        let _ = remote
            .unary_with_timeout("RefreshMcpServers", json!({}), Duration::from_secs(6))
            .await;

        let now_ms = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0);
        let mut lease_file = self.read_leases().await;
        lease_file.leases.retain(|l| l.host != host_alias);
        lease_file.leases.push(ManagedMcpLease {
            host: host_alias.clone(),
            config_path: config_rel_path.clone(),
            token_hash: sha256_hex(session_token),
            pid: std::process::id(),
            created_at_ms: now_ms,
        });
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
        lease_file.leases.retain(|l| l.host != binding.host_alias);
        self.write_leases(&lease_file).await;
    }

    pub async fn unregister_all_mcp(&self) {
        let hosts: Vec<String> = self.bindings.lock().await.keys().cloned().collect();
        for host in hosts {
            self.unregister_mcp_for_host(&host, None).await;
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

async fn write_local_mcp_0600(path: &Path, content: &str) -> Result<()> {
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
}
