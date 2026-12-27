//! Chrome for Testing process lifecycle manager, cross-platform CDP transport
//! (Unix `--remote-debugging-pipe` / Windows ephemeral loopback WebSocket),
//! single-process multi-tab multiplexing, DevTools ring buffers, and profile hygiene.

use crate::browser::{
    picker_script::{
        PickerScriptEvent, build_picker_disable_script, build_picker_enable_script,
        parse_picker_console_message,
    },
    security::{BrowserSecurityGuard, HostDnsResolver, SystemDnsResolver},
};
use anyhow::{Context, Result, anyhow, bail, ensure};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    collections::{HashMap, VecDeque},
    path::{Path, PathBuf},
    process::Stdio,
    sync::{
        Arc, Mutex as StdMutex, RwLock as StdRwLock,
        atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering},
    },
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use tokio::{
    fs,
    process::Child,
    sync::{Mutex, broadcast, mpsc, oneshot},
    task::JoinHandle,
    time::timeout,
};
use uuid::Uuid;

/// Maximum concurrent tabs allowed within the single managed Chrome process.
pub const MAX_BROWSER_TABS: usize = 8;
/// Default browser session key used when callers omit or pass an empty session key.
pub const DEFAULT_BROWSER_SESSION_KEY: &str = "default";

/// Normalizes an optional browser session key, trimming whitespace and falling back to `"default"`.
pub fn normalize_session_key(raw: Option<&str>) -> String {
    match raw.map(str::trim).filter(|s| !s.is_empty()) {
        Some(s) => s.to_owned(),
        None => DEFAULT_BROWSER_SESSION_KEY.to_owned(),
    }
}
/// Per-tab Console log ring buffer capacity.
pub const CONSOLE_BUFFER_CAP: usize = 500;
/// Per-tab Network metadata ring buffer capacity.
pub const NETWORK_BUFFER_CAP: usize = 300;
/// Maximum response body size returned on demand (64 KiB).
pub const MAX_RESPONSE_BODY_BYTES: usize = 64 * 1024;
/// Default idle timeout before gracefully sleeping Chrome to 0 MB RAM.
pub const DEFAULT_IDLE_SLEEP_DURATION: Duration = Duration::from_secs(10 * 60);
/// Time after UI hides and MCP goes quiet before transitioning Running -> Idle.
const RUNNING_TO_IDLE_GRACE: Duration = Duration::from_secs(30);
/// Maximum CDP startup handshake wait.
const LAUNCH_HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(15);
/// Default per-command CDP RPC timeout.
const DEFAULT_CDP_TIMEOUT: Duration = Duration::from_secs(15);

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", tag = "state")]
pub enum BrowserLifecycleState {
    Stopped,
    Starting,
    Running,
    Idle,
    Sleeping,
    Error { message: String },
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ProfileClearMode {
    Cache,
    All,
}

impl ProfileClearMode {
    pub fn from_str_strict(raw: &str) -> Result<Self> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "cache" => Ok(Self::Cache),
            "all" => Ok(Self::All),
            other => bail!("Invalid profile clear mode '{other}' (expected 'cache' or 'all')."),
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ViewportSpec {
    pub width: u32,
    pub height: u32,
    /// `round(dpr * 100)`, e.g. 100 = 1.0x, 200 = 2.0x.
    pub dpr_x100: u16,
    pub mobile: bool,
}

impl Default for ViewportSpec {
    fn default() -> Self {
        Self {
            width: 1280,
            height: 800,
            dpr_x100: 100,
            mobile: false,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BrowserTabInfo {
    pub tab_id: String,
    pub target_id: String,
    pub url: String,
    pub title: String,
    pub loading: bool,
    pub can_go_back: bool,
    pub can_go_forward: bool,
    pub viewport_width: u32,
    pub viewport_height: u32,
    pub dpr_x100: u16,
    pub mobile: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_key: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConsoleEntry {
    pub seq: u64,
    pub tab_id: String,
    pub level: String,
    pub text: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub line_number: Option<u32>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub stack_frames: Vec<String>,
    pub timestamp_ms: u64,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NetworkEntry {
    pub seq: u64,
    pub tab_id: String,
    pub request_id: String,
    pub url: String,
    pub method: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resource_type: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status: Option<u16>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status_text: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mime_type: Option<String>,
    #[serde(default)]
    pub request_headers: HashMap<String, String>,
    #[serde(default)]
    pub response_headers: HashMap<String, String>,
    pub started_at_ms: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub duration_ms: Option<u64>,
    pub encoded_data_length: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub failed_error: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NetworkBodyResult {
    pub request_id: String,
    pub body: String,
    pub base64_encoded: bool,
    pub truncated: bool,
    pub total_bytes: usize,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", tag = "kind")]
pub enum DevtoolsEvent {
    Console {
        entry: ConsoleEntry,
    },
    Network {
        entry: NetworkEntry,
    },
    TabUpdated {
        tab: BrowserTabInfo,
    },
    TabClosed {
        tab_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        session_key: Option<String>,
    },
    LifecycleChanged {
        lifecycle: BrowserLifecycleState,
    },
    AiHighlight {
        tab_id: String,
        action: String,
        x: f64,
        y: f64,
        width: f64,
        height: f64,
    },
    ElementPicked {
        tab_id: String,
        element: Value,
    },
    PickerStateChanged {
        tab_id: String,
        active: bool,
    },
}

/// Fast-path frame emitted directly from CDP `Page.screencastFrame` to `BrowserScreencastHub`.
#[derive(Clone, Debug)]
pub struct RawScreencastFrame {
    pub tab_id: String,
    pub data_base64: String,
    pub cdp_session_id: u32,
    pub device_width: u16,
    pub device_height: u16,
    pub timestamp_ms: u64,
}

pub type ScreencastFrameSink = Arc<dyn Fn(RawScreencastFrame) + Send + Sync>;

#[derive(Clone, Debug)]
pub struct CdpEvent {
    pub session_id: Option<String>,
    pub method: String,
    pub params: Value,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProfileClearResult {
    pub mode: ProfileClearMode,
    pub cleared_bytes: u64,
    pub remaining_bytes: u64,
}

#[derive(Clone, Debug)]
pub struct MouseDispatchInput {
    pub event_type: String, // "mousePressed" | "mouseReleased" | "mouseMoved"
    pub x: f64,
    pub y: f64,
    pub button: String, // "none" | "left" | "middle" | "right"
    pub click_count: i32,
    pub modifiers: i32,
}

#[derive(Clone, Debug)]
pub struct KeyDispatchInput {
    pub event_type: String, // "keyDown" | "keyUp" | "rawKeyDown" | "char"
    pub key: String,
    pub code: String,
    pub text: Option<String>,
    pub windows_virtual_key_code: Option<i32>,
    pub modifiers: i32,
    pub semantic_command: Option<String>,
}

fn now_epoch_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// Builds hardened anti-detection & headless launch flags for Chrome for Testing.
/// Never passes `--no-sandbox` or `--remote-allow-origins=*`.
pub fn build_chrome_launch_args(
    profile_dir: &Path,
    use_pipe: bool,
    target_os: &str,
) -> Vec<String> {
    let mut args = vec![
        "--headless=new".to_owned(),
        format!("--user-data-dir={}", profile_dir.to_string_lossy()),
        "--disable-blink-features=AutomationControlled".to_owned(),
        "--window-size=1280,800".to_owned(),
        "--lang=zh-CN".to_owned(),
        "--no-first-run".to_owned(),
        "--no-default-browser-check".to_owned(),
        "--disable-sync".to_owned(),
        "--disable-features=Translate,OptimizationHints,MediaRouter".to_owned(),
    ];

    if use_pipe {
        args.push("--remote-debugging-pipe".to_owned());
    } else {
        args.push("--remote-debugging-port=0".to_owned());
        args.push("--remote-debugging-address=127.0.0.1".to_owned());
    }

    match target_os {
        "linux" => args.push("--password-store=basic".to_owned()),
        "macos" => args.push("--use-mock-keychain".to_owned()),
        _ => {}
    }

    args.push("about:blank".to_owned());
    args
}

/// Removes `HeadlessChrome/` token while keeping exact version and OS consistent.
pub fn normalize_headless_user_agent(raw_ua: &str) -> String {
    raw_ua.replace("HeadlessChrome/", "Chrome/")
}

/// Builds a CDP `Emulation.setUserAgentOverride` payload with coherent UA & `Sec-CH-UA` metadata.
pub fn build_user_agent_override(raw_ua: &str, product: &str, mobile: bool) -> Value {
    let clean_ua = normalize_headless_user_agent(raw_ua);
    let full_version = product
        .split_once('/')
        .map(|(_, v)| v.trim())
        .filter(|v| !v.is_empty())
        .or_else(|| {
            clean_ua
                .split("Chrome/")
                .nth(1)
                .and_then(|rest| rest.split_whitespace().next())
        })
        .unwrap_or("159.0.0.0");
    let major = full_version.split('.').next().unwrap_or("159");

    let (platform_name, platform_version, arch) = if cfg!(target_os = "macos") {
        (
            "macOS",
            "15.0.0",
            if cfg!(target_arch = "aarch64") {
                "arm"
            } else {
                "x86"
            },
        )
    } else if cfg!(target_os = "windows") {
        ("Windows", "15.0.0", "x86")
    } else {
        (
            "Linux",
            "6.6.0",
            if cfg!(target_arch = "aarch64") {
                "arm"
            } else {
                "x86"
            },
        )
    };

    json!({
        "userAgent": clean_ua,
        "acceptLanguage": "zh-CN,zh;q=0.9,en;q=0.8",
        "platform": if mobile { "Android" } else { platform_name },
        "userAgentMetadata": {
            "brands": [
                { "brand": "Not/A)Brand", "version": "8" },
                { "brand": "Chromium", "version": major },
                { "brand": "Google Chrome", "version": major }
            ],
            "fullVersionList": [
                { "brand": "Not/A)Brand", "version": "8.0.0.0" },
                { "brand": "Chromium", "version": full_version },
                { "brand": "Google Chrome", "version": full_version }
            ],
            "fullVersion": full_version,
            "platform": if mobile { "Android" } else { platform_name },
            "platformVersion": if mobile { "14.0.0" } else { platform_version },
            "architecture": if mobile { "" } else { arch },
            "model": if mobile { "Pixel 8" } else { "" },
            "mobile": mobile,
            "bitness": "64"
        }
    })
}

/// Extracts `ws://127.0.0.1:<port>/devtools/browser/<guid>` and port from Chrome stderr.
pub fn extract_devtools_ws_url(line: &str) -> Option<(String, u16)> {
    let idx = line.find("DevTools listening on ")?;
    let candidate = line[idx + "DevTools listening on ".len()..]
        .split_whitespace()
        .next()?
        .trim();
    let parsed = url::Url::parse(candidate).ok()?;
    if parsed.scheme() != "ws" {
        return None;
    }
    let host = parsed.host_str()?;
    if host != "127.0.0.1" && host != "localhost" && host != "[::1]" {
        return None;
    }
    let port = parsed.port()?;
    Some((candidate.to_owned(), port))
}

/// Parses `<hostname>-<pid>` from a Chromium Unix `SingletonLock` symlink target.
pub fn parse_singleton_lock_pid(target: &str) -> Option<u32> {
    let (_, pid_str) = target.trim().rsplit_once('-')?;
    pid_str.parse::<u32>().ok().filter(|&p| p > 1)
}

#[cfg(unix)]
fn is_pid_alive(pid: u32) -> bool {
    let rc = unsafe { libc::kill(pid as libc::pid_t, 0) };
    if rc == 0 {
        return true;
    }
    let err = std::io::Error::last_os_error();
    // EPERM means process exists (owned by another user); ESRCH means dead.
    err.raw_os_error() != Some(libc::ESRCH)
}

#[cfg(not(unix))]
fn is_pid_alive(_pid: u32) -> bool {
    // On Windows Chromium uses native file locks released automatically by OS on crash.
    false
}

/// Removes stale Chromium `SingletonLock` / `SingletonSocket` / `SingletonCookie` files
/// left behind after an abrupt crash if the recorded PID is no longer alive.
pub fn heal_stale_profile_locks(profile_dir: &Path) -> bool {
    let lock_path = profile_dir.join("SingletonLock");
    let Ok(meta) = std::fs::symlink_metadata(&lock_path) else {
        return false;
    };

    let should_clean = if meta.file_type().is_symlink() {
        match std::fs::read_link(&lock_path) {
            Ok(target) => match parse_singleton_lock_pid(&target.to_string_lossy()) {
                Some(pid) => !is_pid_alive(pid),
                None => false,
            },
            Err(_) => false,
        }
    } else {
        false
    };

    if should_clean {
        for name in ["SingletonLock", "SingletonSocket", "SingletonCookie"] {
            let _ = std::fs::remove_file(profile_dir.join(name));
        }
        true
    } else {
        false
    }
}

/// Cross-platform CDP transport abstraction (Unix pipe fd 3/4 or Windows loopback WebSocket).
struct CdpTransport {
    outgoing_tx: mpsc::UnboundedSender<String>,
    incoming_rx: Option<mpsc::UnboundedReceiver<String>>,
    debug_port: Option<u16>,
    _tasks: Vec<JoinHandle<()>>,
}

#[cfg(unix)]
async fn spawn_chrome_with_transport(
    binary_path: &Path,
    profile_dir: &Path,
) -> Result<(Child, CdpTransport)> {
    use std::io::{BufRead as _, BufReader, Write as _};
    use std::os::unix::io::FromRawFd;

    let mut to_chrome = [0i32; 2];
    let mut from_chrome = [0i32; 2];
    unsafe {
        if libc::pipe(to_chrome.as_mut_ptr()) != 0 {
            bail!(
                "Failed creating CDP write pipe: {}",
                std::io::Error::last_os_error()
            );
        }
        if libc::pipe(from_chrome.as_mut_ptr()) != 0 {
            let err = std::io::Error::last_os_error();
            libc::close(to_chrome[0]);
            libc::close(to_chrome[1]);
            bail!("Failed creating CDP read pipe: {err}");
        }
        // Mark parent ends close-on-exec so child never inherits parent-side ends.
        libc::fcntl(to_chrome[1], libc::F_SETFD, libc::FD_CLOEXEC);
        libc::fcntl(from_chrome[0], libc::F_SETFD, libc::FD_CLOEXEC);
    }

    let child_read_fd = to_chrome[0];
    let parent_write_fd = to_chrome[1];
    let parent_read_fd = from_chrome[0];
    let child_write_fd = from_chrome[1];

    let args = build_chrome_launch_args(profile_dir, true, std::env::consts::OS);
    let mut cmd = crate::ssh::hidden_command(&binary_path.to_string_lossy());
    cmd.args(&args)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .kill_on_drop(true);

    // SAFETY: only async-signal-safe POSIX syscalls (fcntl, dup2, close) run inside pre_exec.
    unsafe {
        cmd.pre_exec(move || {
            let mut r_fd = child_read_fd;
            let mut w_fd = child_write_fd;
            if r_fd == 3 || r_fd == 4 {
                let moved = libc::fcntl(r_fd, libc::F_DUPFD_CLOEXEC, 5);
                if moved < 0 {
                    return Err(std::io::Error::last_os_error());
                }
                libc::close(r_fd);
                r_fd = moved;
            }
            if w_fd == 3 || w_fd == 4 {
                let moved = libc::fcntl(w_fd, libc::F_DUPFD_CLOEXEC, 5);
                if moved < 0 {
                    return Err(std::io::Error::last_os_error());
                }
                libc::close(w_fd);
                w_fd = moved;
            }
            if libc::dup2(r_fd, 3) < 0 {
                return Err(std::io::Error::last_os_error());
            }
            if libc::dup2(w_fd, 4) < 0 {
                return Err(std::io::Error::last_os_error());
            }
            if libc::fcntl(3, libc::F_SETFD, 0) < 0 {
                return Err(std::io::Error::last_os_error());
            }
            if libc::fcntl(4, libc::F_SETFD, 0) < 0 {
                return Err(std::io::Error::last_os_error());
            }
            if r_fd != 3 && r_fd != 4 {
                libc::close(r_fd);
            }
            if w_fd != 3 && w_fd != 4 {
                libc::close(w_fd);
            }
            Ok(())
        });
    }

    let spawn_res = cmd.spawn();
    // Always close child-side pipe ends in the parent process.
    unsafe {
        libc::close(child_read_fd);
        libc::close(child_write_fd);
    }

    let mut child = match spawn_res {
        Ok(c) => c,
        Err(err) => {
            unsafe {
                libc::close(parent_write_fd);
                libc::close(parent_read_fd);
            }
            return Err(err).with_context(|| {
                format!("Launching Chrome for Testing {}", binary_path.display())
            });
        }
    };

    // Drain stderr in background so Chrome never blocks on full stderr buffer.
    let mut tasks = Vec::new();
    if let Some(stderr) = child.stderr.take() {
        tasks.push(tokio::spawn(async move {
            use tokio::io::AsyncBufReadExt as _;
            let mut reader = tokio::io::BufReader::new(stderr).lines();
            while let Ok(Some(line)) = reader.next_line().await {
                if line.contains("FATAL") || line.contains("sandbox") || line.contains("ERROR") {
                    crate::logging::info(&format!("[chrome stderr] {line}"));
                }
            }
        }));
    }

    let parent_write_file = unsafe { std::fs::File::from_raw_fd(parent_write_fd) };
    let parent_read_file = unsafe { std::fs::File::from_raw_fd(parent_read_fd) };

    let (outgoing_tx, mut outgoing_rx) = mpsc::unbounded_channel::<String>();
    let (incoming_tx, incoming_rx) = mpsc::unbounded_channel::<String>();

    // Dedicated blocking writer thread for NUL-delimited CDP frames on fd 3.
    std::thread::Builder::new()
        .name("anticode-cdp-pipe-tx".to_owned())
        .spawn(move || {
            let mut writer = parent_write_file;
            while let Some(msg) = outgoing_rx.blocking_recv() {
                if writer.write_all(msg.as_bytes()).is_err()
                    || writer.write_all(&[0u8]).is_err()
                    || writer.flush().is_err()
                {
                    break;
                }
            }
        })
        .context("Spawning CDP pipe writer thread")?;

    // Dedicated blocking reader thread for NUL-delimited CDP frames from fd 4.
    std::thread::Builder::new()
        .name("anticode-cdp-pipe-rx".to_owned())
        .spawn(move || {
            let mut reader = BufReader::with_capacity(64 * 1024, parent_read_file);
            let mut buf = Vec::with_capacity(16 * 1024);
            loop {
                buf.clear();
                match reader.read_until(0u8, &mut buf) {
                    Ok(0) => break,
                    Ok(_) => {
                        if buf.last() == Some(&0u8) {
                            buf.pop();
                        }
                        if buf.is_empty() {
                            continue;
                        }
                        if let Ok(text) = String::from_utf8(buf.clone())
                            && incoming_tx.send(text).is_err()
                        {
                            break;
                        }
                    }
                    Err(_) => break,
                }
            }
        })
        .context("Spawning CDP pipe reader thread")?;

    Ok((
        child,
        CdpTransport {
            outgoing_tx,
            incoming_rx: Some(incoming_rx),
            debug_port: None,
            _tasks: tasks,
        },
    ))
}

#[cfg(windows)]
async fn spawn_chrome_with_transport(
    binary_path: &Path,
    profile_dir: &Path,
) -> Result<(Child, CdpTransport)> {
    use futures_util::{SinkExt, StreamExt};
    use tokio::io::AsyncBufReadExt as _;
    use tokio_tungstenite::tungstenite::Message as WsMessage;

    let args = build_chrome_launch_args(profile_dir, false, "windows");
    let mut cmd = crate::ssh::hidden_command(&binary_path.to_string_lossy());
    cmd.args(&args)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .kill_on_drop(true);

    let mut child = cmd
        .spawn()
        .with_context(|| format!("Launching Chrome for Testing {}", binary_path.display()))?;
    crate::process_job::assign_child(&child);

    let stderr = child.stderr.take().context("Missing Chrome stderr")?;
    let mut lines = tokio::io::BufReader::new(stderr).lines();
    let (ws_url, port) = timeout(LAUNCH_HANDSHAKE_TIMEOUT, async {
        while let Ok(Some(line)) = lines.next_line().await {
            if let Some(found) = extract_devtools_ws_url(&line) {
                return Ok(found);
            }
        }
        bail!("Chrome exited before reporting its loopback DevTools WebSocket endpoint.");
    })
    .await
    .context("Timed out waiting for Chrome DevTools loopback endpoint")??;

    let mut tasks = Vec::new();
    tasks.push(tokio::spawn(async move {
        while let Ok(Some(_)) = lines.next_line().await {}
    }));

    let tcp = tokio::net::TcpStream::connect(("127.0.0.1", port))
        .await
        .with_context(|| format!("Connecting to Chrome loopback CDP on 127.0.0.1:{port}"))?;
    let (ws_stream, _) = tokio_tungstenite::client_async(ws_url.as_str(), tcp)
        .await
        .context("WebSocket handshake with Chrome DevTools failed")?;

    let (mut ws_write, mut ws_read) = ws_stream.split();
    let (outgoing_tx, mut outgoing_rx) = mpsc::unbounded_channel::<String>();
    let (incoming_tx, incoming_rx) = mpsc::unbounded_channel::<String>();

    tasks.push(tokio::spawn(async move {
        while let Some(msg) = outgoing_rx.recv().await {
            if ws_write.send(WsMessage::Text(msg.into())).await.is_err() {
                break;
            }
        }
    }));

    tasks.push(tokio::spawn(async move {
        while let Some(Ok(frame)) = ws_read.next().await {
            if let WsMessage::Text(txt) = frame {
                if incoming_tx.send(txt.to_string()).is_err() {
                    break;
                }
            }
        }
    }));

    Ok((
        child,
        CdpTransport {
            outgoing_tx,
            incoming_rx: Some(incoming_rx),
            debug_port: Some(port),
            _tasks: tasks,
        },
    ))
}

struct TabRecord {
    info: BrowserTabInfo,
    session_id: String,
    session_key: String,
    last_used_ms: u64,
    console_logs: VecDeque<ConsoleEntry>,
    network_entries: VecDeque<NetworkEntry>,
    network_index: HashMap<String, usize>,
    next_console_seq: u64,
    next_network_seq: u64,
    screencast_active: bool,
    picker_nonce: Option<String>,
}

impl TabRecord {
    fn push_console(&mut self, mut entry: ConsoleEntry) -> ConsoleEntry {
        self.next_console_seq = self.next_console_seq.saturating_add(1);
        entry.seq = self.next_console_seq;
        if self.console_logs.len() >= CONSOLE_BUFFER_CAP {
            self.console_logs.pop_front();
        }
        self.console_logs.push_back(entry.clone());
        entry
    }

    fn upsert_network_start(&mut self, mut entry: NetworkEntry) -> NetworkEntry {
        self.next_network_seq = self.next_network_seq.saturating_add(1);
        entry.seq = self.next_network_seq;
        if self.network_entries.len() >= NETWORK_BUFFER_CAP {
            if let Some(removed) = self.network_entries.pop_front() {
                self.network_index.remove(&removed.request_id);
            }
            self.rebuild_network_index();
        }
        let idx = self.network_entries.len();
        self.network_index.insert(entry.request_id.clone(), idx);
        self.network_entries.push_back(entry.clone());
        entry
    }

    fn update_network(
        &mut self,
        request_id: &str,
        updater: impl FnOnce(&mut NetworkEntry),
    ) -> Option<NetworkEntry> {
        let &idx = self.network_index.get(request_id)?;
        let entry = self.network_entries.get_mut(idx)?;
        updater(entry);
        Some(entry.clone())
    }

    fn rebuild_network_index(&mut self) {
        self.network_index.clear();
        for (idx, item) in self.network_entries.iter().enumerate() {
            self.network_index.insert(item.request_id.clone(), idx);
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum FetchInterceptDecision {
    Allow,
    Block(String),
}

/// Evaluates whether an intercepted CDP `Fetch.requestPaused` request is permitted under L3
/// SSRF / protocol / DNS-rebinding / host control-plane port rules.
pub async fn decide_fetch_request_action(
    security: &BrowserSecurityGuard,
    resolver: &dyn HostDnsResolver,
    raw_url: &str,
    resource_type: Option<&str>,
) -> FetchInterceptDecision {
    let trimmed = raw_url.trim();
    if trimmed.is_empty() || trimmed.eq_ignore_ascii_case("about:blank") {
        return FetchInterceptDecision::Allow;
    }
    let lower = trimmed.to_ascii_lowercase();
    if lower.starts_with("blob:") {
        return FetchInterceptDecision::Allow;
    }
    if lower.starts_with("data:") {
        let is_doc = resource_type.is_some_and(|rt| {
            rt.eq_ignore_ascii_case("document") || rt.eq_ignore_ascii_case("subdocument")
        });
        let meta = lower
            .strip_prefix("data:")
            .unwrap_or("")
            .split(',')
            .next()
            .unwrap_or("")
            .trim();
        let dangerous_mime = meta.is_empty()
            || meta.starts_with("text/html")
            || meta.starts_with("application/xhtml")
            || meta.starts_with("image/svg+xml")
            || meta.starts_with("text/javascript")
            || meta.starts_with("application/javascript")
            || meta.starts_with(";base64");
        if is_doc || dangerous_mime {
            return FetchInterceptDecision::Block(
                "安全策略禁止导航或执行危险 data: 文档/脚本资源。".to_owned(),
            );
        }
        return FetchInterceptDecision::Allow;
    }

    match security.validate_navigation_url_with_dns(trimmed, resolver).await {
        Ok(_) => FetchInterceptDecision::Allow,
        Err(reason) => FetchInterceptDecision::Block(reason.to_string()),
    }
}

struct LiveSession {
    child: Mutex<Option<Child>>,
    outgoing_tx: mpsc::UnboundedSender<String>,
    pending: Arc<StdMutex<HashMap<u64, oneshot::Sender<Result<Value>>>>>,
    next_id: Arc<AtomicU64>,
    debug_port: Option<u16>,
    dispatch_task: JoinHandle<()>,
    _transport_tasks: Vec<JoinHandle<()>>,
}

async fn send_cdp_raw(
    outgoing_tx: &mpsc::UnboundedSender<String>,
    next_id: &AtomicU64,
    pending: &StdMutex<HashMap<u64, oneshot::Sender<Result<Value>>>>,
    session_id: Option<&str>,
    method: &str,
    params: Value,
    timeout_dur: Duration,
) -> Result<Value> {
    let id = next_id.fetch_add(1, Ordering::Relaxed);
    let (tx, rx) = oneshot::channel();
    {
        let mut map = pending.lock().unwrap_or_else(|e| e.into_inner());
        map.insert(id, tx);
    }

    let mut req = json!({
        "id": id,
        "method": method,
        "params": params,
    });
    if let Some(sid) = session_id {
        req["sessionId"] = Value::String(sid.to_owned());
    }

    let payload = serde_json::to_string(&req)?;
    if outgoing_tx.send(payload).is_err() {
        pending
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&id);
        bail!("CDP transport channel is closed.");
    }

    match timeout(timeout_dur, rx).await {
        Ok(Ok(res)) => res,
        Ok(Err(_)) => bail!("CDP connection closed while waiting for '{method}'."),
        Err(_) => {
            pending
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .remove(&id);
            bail!("Timed out waiting for CDP method '{method}'.");
        }
    }
}

impl LiveSession {
    async fn send_cdp(
        &self,
        session_id: Option<&str>,
        method: &str,
        params: Value,
        timeout_dur: Duration,
    ) -> Result<Value> {
        send_cdp_raw(
            &self.outgoing_tx,
            &self.next_id,
            &self.pending,
            session_id,
            method,
            params,
            timeout_dur,
        )
        .await
    }
}

struct SharedBrowserState {
    security: BrowserSecurityGuard,
    lifecycle: StdRwLock<BrowserLifecycleState>,
    session: Mutex<Option<Arc<LiveSession>>>,
    browser_version_info: StdRwLock<(String, String)>,
    tabs: StdRwLock<HashMap<String, TabRecord>>,
    session_to_tab: StdRwLock<HashMap<String, String>>,
    target_to_tab: StdRwLock<HashMap<String, String>>,
    tab_order: StdRwLock<Vec<String>>,
    active_session_key: StdRwLock<String>,
    session_active_tabs: StdRwLock<HashMap<String, String>>,
    active_tab_id: StdRwLock<Option<String>>,
    last_activity_ts: AtomicU64,
    /// `(session_key, url)` snapshot captured before idle sleep so wake-up restores each tab
    /// back into its original session without leaking across sessions.
    sleep_snapshot_urls: StdMutex<Vec<(String, String)>>,
    last_activity: StdMutex<Instant>,
    ui_visible: AtomicBool,
    in_flight_mcp: AtomicUsize,
    screencast_sink: StdRwLock<Option<ScreencastFrameSink>>,
    cdp_events_tx: broadcast::Sender<CdpEvent>,
    devtools_tx: broadcast::Sender<DevtoolsEvent>,
}

impl SharedBrowserState {
    fn new(security: BrowserSecurityGuard) -> Self {
        let (cdp_events_tx, _) = broadcast::channel(512);
        let (devtools_tx, _) = broadcast::channel(512);
        Self {
            security,
            lifecycle: StdRwLock::new(BrowserLifecycleState::Stopped),
            session: Mutex::new(None),
            browser_version_info: StdRwLock::new((String::new(), String::new())),
            tabs: StdRwLock::new(HashMap::new()),
            session_to_tab: StdRwLock::new(HashMap::new()),
            target_to_tab: StdRwLock::new(HashMap::new()),
            tab_order: StdRwLock::new(Vec::new()),
            active_session_key: StdRwLock::new(DEFAULT_BROWSER_SESSION_KEY.to_owned()),
            session_active_tabs: StdRwLock::new(HashMap::new()),
            active_tab_id: StdRwLock::new(None),
            last_activity_ts: AtomicU64::new(0),
            sleep_snapshot_urls: StdMutex::new(Vec::new()),
            last_activity: StdMutex::new(Instant::now()),
            ui_visible: AtomicBool::new(false),
            in_flight_mcp: AtomicUsize::new(0),
            screencast_sink: StdRwLock::new(None),
            cdp_events_tx,
            devtools_tx,
        }
    }

    fn set_lifecycle(&self, next: BrowserLifecycleState) {
        {
            let mut g = self.lifecycle.write().unwrap_or_else(|e| e.into_inner());
            if *g == next {
                return;
            }
            *g = next.clone();
        }
        let _ = self
            .devtools_tx
            .send(DevtoolsEvent::LifecycleChanged { lifecycle: next });
    }

    fn touch_activity(&self) {
        *self.last_activity.lock().unwrap_or_else(|e| e.into_inner()) = Instant::now();
    }

    fn next_activity_ms(&self) -> u64 {
        let now = now_epoch_ms();
        let mut prev = self.last_activity_ts.load(Ordering::Relaxed);
        loop {
            let next = now.max(prev.saturating_add(1));
            match self.last_activity_ts.compare_exchange_weak(
                prev,
                next,
                Ordering::Relaxed,
                Ordering::Relaxed,
            ) {
                Ok(_) => return next,
                Err(cur) => prev = cur,
            }
        }
    }

    fn clear_tabs_state(&self) {
        self.tab_order
            .write()
            .unwrap_or_else(|e| e.into_inner())
            .clear();
        self.tabs.write().unwrap_or_else(|e| e.into_inner()).clear();
        self.session_to_tab
            .write()
            .unwrap_or_else(|e| e.into_inner())
            .clear();
        self.target_to_tab
            .write()
            .unwrap_or_else(|e| e.into_inner())
            .clear();
        self.session_active_tabs
            .write()
            .unwrap_or_else(|e| e.into_inner())
            .clear();
        *self
            .active_tab_id
            .write()
            .unwrap_or_else(|e| e.into_inner()) = None;
    }
}

/// Manages the single lazy-started Chrome for Testing instance and all browser tabs.
#[derive(Clone)]
pub struct ChromeProcessManager {
    profile_dir: PathBuf,
    idle_sleep_duration: Duration,
    launch_lock: Arc<Mutex<()>>,
    shared: Arc<SharedBrowserState>,
    idle_monitor_started: Arc<AtomicBool>,
}

impl ChromeProcessManager {
    pub fn new(profile_dir: PathBuf) -> Self {
        Self::with_security(profile_dir, BrowserSecurityGuard::default())
    }

    pub fn with_security(profile_dir: PathBuf, security: BrowserSecurityGuard) -> Self {
        Self::with_idle_duration_and_security(profile_dir, DEFAULT_IDLE_SLEEP_DURATION, security)
    }

    pub fn with_idle_duration(profile_dir: PathBuf, idle_sleep_duration: Duration) -> Self {
        Self::with_idle_duration_and_security(
            profile_dir,
            idle_sleep_duration,
            BrowserSecurityGuard::default(),
        )
    }

    pub fn with_idle_duration_and_security(
        profile_dir: PathBuf,
        idle_sleep_duration: Duration,
        security: BrowserSecurityGuard,
    ) -> Self {
        Self {
            profile_dir,
            idle_sleep_duration,
            launch_lock: Arc::new(Mutex::new(())),
            shared: Arc::new(SharedBrowserState::new(security)),
            idle_monitor_started: Arc::new(AtomicBool::new(false)),
        }
    }

    pub fn profile_dir(&self) -> &Path {
        &self.profile_dir
    }

    pub fn lifecycle_state(&self) -> BrowserLifecycleState {
        self.shared
            .lifecycle
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }

    pub async fn cdp_debug_port(&self) -> Option<u16> {
        self.shared
            .session
            .lock()
            .await
            .as_ref()
            .and_then(|s| s.debug_port)
    }

    pub fn set_screencast_sink(&self, sink: Option<ScreencastFrameSink>) {
        *self
            .shared
            .screencast_sink
            .write()
            .unwrap_or_else(|e| e.into_inner()) = sink;
    }

    pub fn subscribe_cdp_events(&self) -> broadcast::Receiver<CdpEvent> {
        self.shared.cdp_events_tx.subscribe()
    }

    pub fn subscribe_devtools(&self) -> broadcast::Receiver<DevtoolsEvent> {
        self.shared.devtools_tx.subscribe()
    }

    pub fn emit_ai_highlight(&self, tab_id: &str, action: &str, x: f64, y: f64, w: f64, h: f64) {
        let _ = self.shared.devtools_tx.send(DevtoolsEvent::AiHighlight {
            tab_id: tab_id.to_owned(),
            action: action.to_owned(),
            x,
            y,
            width: w,
            height: h,
        });
    }

    pub fn mark_activity(&self) {
        self.shared.touch_activity();
        if self.lifecycle_state() == BrowserLifecycleState::Idle {
            self.shared.set_lifecycle(BrowserLifecycleState::Running);
        }
    }

    pub fn set_ui_visible(&self, visible: bool) {
        self.shared.ui_visible.store(visible, Ordering::Relaxed);
        if visible {
            self.mark_activity();
        }
    }

    pub fn begin_mcp_call(&self) -> McpActivityGuard {
        self.shared.in_flight_mcp.fetch_add(1, Ordering::Relaxed);
        self.mark_activity();
        McpActivityGuard {
            shared: Arc::clone(&self.shared),
        }
    }

    fn ensure_idle_monitor_started(&self) {
        if self.idle_monitor_started.swap(true, Ordering::SeqCst) {
            return;
        }
        let mgr = self.clone();
        tokio::spawn(async move {
            let tick = mgr
                .idle_sleep_duration
                .min(Duration::from_secs(15))
                .max(Duration::from_millis(200));
            loop {
                tokio::time::sleep(tick).await;
                let state = mgr.lifecycle_state();
                let ui_visible = mgr.shared.ui_visible.load(Ordering::Relaxed);
                let in_flight = mgr.shared.in_flight_mcp.load(Ordering::Relaxed);
                let idle_for = mgr
                    .shared
                    .last_activity
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .elapsed();

                match state {
                    BrowserLifecycleState::Running
                        if !ui_visible && in_flight == 0 && idle_for >= RUNNING_TO_IDLE_GRACE =>
                    {
                        mgr.stop_all_screencasts().await;
                        mgr.shared.set_lifecycle(BrowserLifecycleState::Idle);
                    }
                    BrowserLifecycleState::Idle
                        if !ui_visible
                            && in_flight == 0
                            && idle_for >= mgr.idle_sleep_duration =>
                    {
                        let _ = mgr.sleep_now().await;
                    }
                    _ => {}
                }
            }
        });
    }

    /// Lazily starts Chrome for Testing with single-flight locking if not already running.
    pub async fn ensure_running(&self, executable_path: &Path) -> Result<()> {
        self.ensure_idle_monitor_started();
        self.mark_activity();

        if self.shared.session.lock().await.is_some() {
            if self.lifecycle_state() == BrowserLifecycleState::Idle {
                self.shared.set_lifecycle(BrowserLifecycleState::Running);
            }
            return Ok(());
        }

        let _launch_guard = self.launch_lock.lock().await;
        if self.shared.session.lock().await.is_some() {
            self.shared.set_lifecycle(BrowserLifecycleState::Running);
            return Ok(());
        }

        ensure!(
            executable_path.is_file(),
            "浏览器内核可执行文件不存在：{}",
            executable_path.display()
        );

        self.shared.set_lifecycle(BrowserLifecycleState::Starting);
        fs::create_dir_all(&self.profile_dir).await?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = fs::set_permissions(&self.profile_dir, std::fs::Permissions::from_mode(0o700))
                .await;
        }
        let healed = heal_stale_profile_locks(&self.profile_dir);
        if healed {
            crate::logging::info("Healed stale Chrome profile SingletonLock before launch");
        }

        let spawn_result = spawn_chrome_with_transport(executable_path, &self.profile_dir).await;
        let (child, mut transport) = match spawn_result {
            Ok(pair) => pair,
            Err(err) => {
                self.shared.set_lifecycle(BrowserLifecycleState::Error {
                    message: format!("{err:#}"),
                });
                return Err(err);
            }
        };

        let incoming_rx = transport
            .incoming_rx
            .take()
            .context("CDP transport missing incoming receiver")?;
        let pending: Arc<StdMutex<HashMap<u64, oneshot::Sender<Result<Value>>>>> =
            Arc::new(StdMutex::new(HashMap::new()));
        let next_id = Arc::new(AtomicU64::new(1));
        let shared_for_loop = Arc::clone(&self.shared);
        let pending_for_loop = Arc::clone(&pending);
        let outgoing_for_loop = transport.outgoing_tx.clone();
        let next_id_for_loop = Arc::clone(&next_id);

        let dispatch_task = tokio::spawn(async move {
            run_cdp_incoming_loop(
                incoming_rx,
                outgoing_for_loop,
                next_id_for_loop,
                pending_for_loop,
                shared_for_loop,
            )
            .await;
        });

        let session = Arc::new(LiveSession {
            child: Mutex::new(Some(child)),
            outgoing_tx: transport.outgoing_tx,
            pending,
            next_id,
            debug_port: transport.debug_port,
            dispatch_task,
            _transport_tasks: transport._tasks,
        });

        let version_info = match session
            .send_cdp(None, "Browser.getVersion", json!({}), LAUNCH_HANDSHAKE_TIMEOUT)
            .await
        {
            Ok(v) => v,
            Err(err) => {
                self.teardown_live_session(session, Duration::from_millis(500))
                    .await;
                self.shared.set_lifecycle(BrowserLifecycleState::Error {
                    message: format!("CDP 握手失败：{err:#}"),
                });
                return Err(err);
            }
        };

        let raw_ua = version_info
            .get("userAgent")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_owned();
        let product = version_info
            .get("product")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_owned();
        *self
            .shared
            .browser_version_info
            .write()
            .unwrap_or_else(|e| e.into_inner()) = (raw_ua, product);

        let _ = session
            .send_cdp(
                None,
                "Target.setDiscoverTargets",
                json!({ "discover": true }),
                DEFAULT_CDP_TIMEOUT,
            )
            .await;
        let _ = session
            .send_cdp(
                None,
                "Target.setAutoAttach",
                json!({
                    "autoAttach": true,
                    "waitForDebuggerOnStart": true,
                    "flatten": true
                }),
                DEFAULT_CDP_TIMEOUT,
            )
            .await;

        *self.shared.session.lock().await = Some(Arc::clone(&session));
        self.shared.set_lifecycle(BrowserLifecycleState::Running);

        // Attach existing initial page target(s) or restore pre-sleep URLs.
        let _ = self
            .attach_existing_or_restore_tabs(&session, &version_info)
            .await;
        Ok(())
    }

    async fn attach_existing_or_restore_tabs(
        &self,
        session: &Arc<LiveSession>,
        version_info: &Value,
    ) -> Result<()> {
        let raw_ua = version_info
            .get("userAgent")
            .and_then(Value::as_str)
            .unwrap_or("");
        let product = version_info
            .get("product")
            .and_then(Value::as_str)
            .unwrap_or("");

        let targets_res = session
            .send_cdp(None, "Target.getTargets", json!({}), DEFAULT_CDP_TIMEOUT)
            .await?;
        let mut attached_initial: Option<(String, String)> = None;
        if let Some(infos) = targets_res.get("targetInfos").and_then(Value::as_array) {
            for info in infos {
                if info.get("type").and_then(Value::as_str) != Some("page") {
                    continue;
                }
                if let Some(target_id) = info.get("targetId").and_then(Value::as_str) {
                    let url = info
                        .get("url")
                        .and_then(Value::as_str)
                        .unwrap_or("about:blank");
                    let title = info.get("title").and_then(Value::as_str).unwrap_or("");
                    if let Ok(tab) = self
                        .attach_page_target(
                            session, target_id, url, title, raw_ua, product, None, None,
                        )
                        .await
                    {
                        let init_session = normalize_session_key(tab.session_key.as_deref());
                        attached_initial = Some((tab.tab_id, init_session));
                        break;
                    }
                }
            }
        }

        let snapshot_entries = {
            let mut guard = self
                .shared
                .sleep_snapshot_urls
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            std::mem::take(&mut *guard)
        };
        if !snapshot_entries.is_empty() {
            let initial_ref = attached_initial
                .as_ref()
                .map(|(tid, sk)| (tid.as_str(), sk.as_str()));
            for action in plan_sleep_restore(initial_ref, snapshot_entries) {
                match action {
                    SleepRestoreAction::NavigateInitial { tab_id, url } => {
                        let _ = self.navigate_tab(&tab_id, "goto", Some(&url)).await;
                    }
                    SleepRestoreAction::CreateInSession { session_key, url } => {
                        let _ = self
                            .create_tab_for_session(Some(&url), None, Some(&session_key))
                            .await;
                    }
                }
            }
        } else if attached_initial.is_none() {
            let _ = self.create_tab(Some("about:blank"), None).await;
        }
        Ok(())
    }

    /// Reassigns an already-attached tab to an explicit `target_session` (handling races where
    /// `Target.attachedToTarget` auto-attached the page under the current `active_session_key`
    /// before `attach_page_target(..., Some(target_session))` ran).
    fn reassign_tab_session(
        &self,
        tab_id: &str,
        target_session: &str,
    ) -> Option<(BrowserTabInfo, Option<String>)> {
        let next_session = normalize_session_key(Some(target_session));
        let used_ms = self.shared.next_activity_ms();

        let (updated_info, moved_from) = {
            let order = self
                .shared
                .tab_order
                .read()
                .unwrap_or_else(|e| e.into_inner());
            let mut tabs = self.shared.tabs.write().unwrap_or_else(|e| e.into_inner());
            let cur_session = self
                .shared
                .active_session_key
                .read()
                .unwrap_or_else(|e| e.into_inner());
            let mut sess_map = self
                .shared
                .session_active_tabs
                .write()
                .unwrap_or_else(|e| e.into_inner());
            let mut active = self
                .shared
                .active_tab_id
                .write()
                .unwrap_or_else(|e| e.into_inner());

            let old_session = tabs.get(tab_id)?.session_key.clone();
            if let Some(rec) = tabs.get_mut(tab_id) {
                rec.session_key = next_session.clone();
                rec.info.session_key = Some(next_session.clone());
                rec.last_used_ms = used_ms;
            }

            let moved_from = if old_session != next_session {
                if sess_map.get(&old_session).map(String::as_str) == Some(tab_id) {
                    let fallback_old = order
                        .iter()
                        .rev()
                        .find(|id| {
                            id.as_str() != tab_id
                                && tabs.get(*id).is_some_and(|r| r.session_key == old_session)
                        })
                        .cloned();
                    match fallback_old {
                        Some(id) => {
                            sess_map.insert(old_session.clone(), id);
                        }
                        None => {
                            sess_map.remove(&old_session);
                        }
                    }
                }
                if *cur_session == old_session && active.as_deref() == Some(tab_id) {
                    *active = sess_map
                        .get(&old_session)
                        .filter(|id| tabs.get(*id).is_some_and(|r| r.session_key == old_session))
                        .cloned();
                }
                Some(old_session)
            } else {
                None
            };

            sess_map.insert(next_session.clone(), tab_id.to_owned());
            if *cur_session == next_session {
                *active = Some(tab_id.to_owned());
            }

            let info = tabs.get(tab_id)?.info.clone();
            (info, moved_from)
        };

        if let Some(ref old_sk) = moved_from {
            let _ = self.shared.devtools_tx.send(DevtoolsEvent::TabClosed {
                tab_id: tab_id.to_owned(),
                session_key: Some(old_sk.clone()),
            });
            let _ = self.shared.devtools_tx.send(DevtoolsEvent::TabUpdated {
                tab: updated_info.clone(),
            });
        }

        Some((updated_info, moved_from))
    }

    #[allow(clippy::too_many_arguments)]
    async fn attach_page_target(
        &self,
        session: &Arc<LiveSession>,
        target_id: &str,
        url: &str,
        title: &str,
        raw_ua: &str,
        product: &str,
        viewport: Option<ViewportSpec>,
        session_key: Option<&str>,
    ) -> Result<BrowserTabInfo> {
        let existing = {
            let existing_tab_id = self
                .shared
                .target_to_tab
                .read()
                .unwrap_or_else(|e| e.into_inner())
                .get(target_id)
                .cloned();
            existing_tab_id.and_then(|id| {
                self.shared
                    .tabs
                    .read()
                    .unwrap_or_else(|e| e.into_inner())
                    .get(&id)
                    .map(|r| (id, r.session_id.clone(), r.info.clone()))
            })
        };
        if let Some((existing_tab_id, existing_sid, mut info)) = existing {
            if let Some(explicit_sk) = session_key.map(str::trim).filter(|s| !s.is_empty())
                && let Some((reconciled, _)) =
                    self.reassign_tab_session(&existing_tab_id, explicit_sk)
            {
                info = reconciled;
            }
            // Ensure Fetch L3 interception is active and release debugger hold if newly auto-attached.
            let _ = session
                .send_cdp(
                    Some(&existing_sid),
                    "Fetch.enable",
                    json!({ "patterns": [{ "urlPattern": "*", "requestStage": "Request" }] }),
                    DEFAULT_CDP_TIMEOUT,
                )
                .await;
            let _ = session
                .send_cdp(
                    Some(&existing_sid),
                    "Runtime.runIfWaitingForDebugger",
                    json!({}),
                    Duration::from_secs(3),
                )
                .await;
            return Ok(info);
        }

        let attach_res = session
            .send_cdp(
                None,
                "Target.attachToTarget",
                json!({ "targetId": target_id, "flatten": true }),
                DEFAULT_CDP_TIMEOUT,
            )
            .await?;
        let cdp_session_id = attach_res
            .get("sessionId")
            .and_then(Value::as_str)
            .context("Target.attachToTarget missing sessionId")?
            .to_owned();

        let vp = viewport.unwrap_or_default();
        let tab_id = format!("tab-{}", Uuid::new_v4().simple());
        let target_session = match session_key.map(str::trim).filter(|s| !s.is_empty()) {
            Some(s) => s.to_owned(),
            None => self.active_session_key(),
        };
        let used_ms = self.shared.next_activity_ms();
        let info = BrowserTabInfo {
            tab_id: tab_id.clone(),
            target_id: target_id.to_owned(),
            url: url.to_owned(),
            title: title.to_owned(),
            loading: false,
            can_go_back: false,
            can_go_forward: false,
            viewport_width: vp.width,
            viewport_height: vp.height,
            dpr_x100: vp.dpr_x100,
            mobile: vp.mobile,
            session_key: Some(target_session.clone()),
        };

        {
            let mut order = self
                .shared
                .tab_order
                .write()
                .unwrap_or_else(|e| e.into_inner());
            let mut tabs = self.shared.tabs.write().unwrap_or_else(|e| e.into_inner());
            let cur_session = self
                .shared
                .active_session_key
                .read()
                .unwrap_or_else(|e| e.into_inner());
            let mut sess_map = self
                .shared
                .session_active_tabs
                .write()
                .unwrap_or_else(|e| e.into_inner());
            let mut active = self
                .shared
                .active_tab_id
                .write()
                .unwrap_or_else(|e| e.into_inner());
            tabs.insert(
                tab_id.clone(),
                TabRecord {
                    info: info.clone(),
                    session_id: cdp_session_id.clone(),
                    session_key: target_session.clone(),
                    last_used_ms: used_ms,
                    console_logs: VecDeque::with_capacity(64),
                    network_entries: VecDeque::with_capacity(64),
                    network_index: HashMap::new(),
                    next_console_seq: 0,
                    next_network_seq: 0,
                    screencast_active: false,
                    picker_nonce: None,
                },
            );
            order.push(tab_id.clone());
            sess_map.entry(target_session.clone()).or_insert_with(|| tab_id.clone());
            if *cur_session == target_session && active.is_none() {
                *active = Some(tab_id.clone());
            }
        }
        self.shared
            .session_to_tab
            .write()
            .unwrap_or_else(|e| e.into_inner())
            .insert(cdp_session_id.clone(), tab_id.clone());
        self.shared
            .target_to_tab
            .write()
            .unwrap_or_else(|e| e.into_inner())
            .insert(target_id.to_owned(), tab_id.clone());

        // Enable essential DevTools domains, L3 Fetch interceptor, and align UA/Client Hints + viewport.
        for domain in [
            "Page.enable",
            "Runtime.enable",
            "Log.enable",
            "Network.enable",
            "DOM.enable",
        ] {
            let _ = session
                .send_cdp(Some(&cdp_session_id), domain, json!({}), DEFAULT_CDP_TIMEOUT)
                .await;
        }
        let _ = session
            .send_cdp(
                Some(&cdp_session_id),
                "Fetch.enable",
                json!({ "patterns": [{ "urlPattern": "*", "requestStage": "Request" }] }),
                DEFAULT_CDP_TIMEOUT,
            )
            .await;
        if !raw_ua.is_empty() {
            let ua_override = build_user_agent_override(raw_ua, product, vp.mobile);
            let _ = session
                .send_cdp(
                    Some(&cdp_session_id),
                    "Emulation.setUserAgentOverride",
                    ua_override,
                    DEFAULT_CDP_TIMEOUT,
                )
                .await;
        }
        let _ = session
            .send_cdp(
                Some(&cdp_session_id),
                "Emulation.setDeviceMetricsOverride",
                json!({
                    "width": vp.width,
                    "height": vp.height,
                    "deviceScaleFactor": (vp.dpr_x100 as f64) / 100.0,
                    "mobile": vp.mobile,
                }),
                DEFAULT_CDP_TIMEOUT,
            )
            .await;
        let _ = session
            .send_cdp(
                Some(&cdp_session_id),
                "Runtime.runIfWaitingForDebugger",
                json!({}),
                Duration::from_secs(3),
            )
            .await;

        let _ = self
            .shared
            .devtools_tx
            .send(DevtoolsEvent::TabUpdated { tab: info.clone() });
        Ok(info)
    }

    async fn require_session(&self) -> Result<Arc<LiveSession>> {
        self.shared
            .session
            .lock()
            .await
            .clone()
            .context("浏览器尚未启动，请先启动或等待懒启动完成。")
    }

    fn tab_cdp_session_id(&self, tab_id: &str) -> Result<String> {
        self.shared
            .tabs
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .get(tab_id)
            .map(|r| r.session_id.clone())
            .with_context(|| format!("找不到浏览器标签页：{tab_id}"))
    }

    pub fn active_session_key(&self) -> String {
        self.shared
            .active_session_key
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }

    pub fn tab_session_key(&self, tab_id: &str) -> Option<String> {
        self.shared
            .tabs
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .get(tab_id)
            .map(|r| r.session_key.clone())
    }

    pub fn list_all_tabs(&self) -> Vec<BrowserTabInfo> {
        let order = self
            .shared
            .tab_order
            .read()
            .unwrap_or_else(|e| e.into_inner());
        let tabs = self.shared.tabs.read().unwrap_or_else(|e| e.into_inner());
        order
            .iter()
            .filter_map(|id| tabs.get(id).map(|r| r.info.clone()))
            .collect()
    }

    pub fn list_tabs_for_session(&self, session_key: Option<&str>) -> Vec<BrowserTabInfo> {
        let target = match session_key.map(str::trim).filter(|s| !s.is_empty()) {
            Some(s) => s.to_owned(),
            None => self.active_session_key(),
        };
        let order = self
            .shared
            .tab_order
            .read()
            .unwrap_or_else(|e| e.into_inner());
        let tabs = self.shared.tabs.read().unwrap_or_else(|e| e.into_inner());
        order
            .iter()
            .filter_map(|id| {
                tabs.get(id)
                    .filter(|r| r.session_key == target)
                    .map(|r| r.info.clone())
            })
            .collect()
    }

    pub fn list_tabs(&self) -> Vec<BrowserTabInfo> {
        self.list_tabs_for_session(None)
    }

    pub fn active_tab_id(&self) -> Option<String> {
        self.shared
            .active_tab_id
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }

    pub fn active_tab_id_for_session(&self, session_key: &str) -> Option<String> {
        let target = normalize_session_key(Some(session_key));
        let order = self
            .shared
            .tab_order
            .read()
            .unwrap_or_else(|e| e.into_inner());
        let tabs = self.shared.tabs.read().unwrap_or_else(|e| e.into_inner());
        let cur_session = self
            .shared
            .active_session_key
            .read()
            .unwrap_or_else(|e| e.into_inner());
        let sess_map = self
            .shared
            .session_active_tabs
            .read()
            .unwrap_or_else(|e| e.into_inner());
        let active = self
            .shared
            .active_tab_id
            .read()
            .unwrap_or_else(|e| e.into_inner());

        if *cur_session == target
            && let Some(id) = active.as_ref()
            && tabs.get(id).is_some_and(|r| r.session_key == target)
        {
            return Some(id.clone());
        }
        if let Some(id) = sess_map.get(&target)
            && tabs.get(id).is_some_and(|r| r.session_key == target)
        {
            return Some(id.clone());
        }
        order
            .iter()
            .find(|id| tabs.get(*id).is_some_and(|r| r.session_key == target))
            .cloned()
    }

    pub fn set_active_session(&self, session_key: &str) -> (Vec<BrowserTabInfo>, Option<String>) {
        let target = normalize_session_key(Some(session_key));
        let used_ms = self.shared.next_activity_ms();
        let order = self
            .shared
            .tab_order
            .read()
            .unwrap_or_else(|e| e.into_inner());
        let mut tabs = self.shared.tabs.write().unwrap_or_else(|e| e.into_inner());
        let mut cur_session = self
            .shared
            .active_session_key
            .write()
            .unwrap_or_else(|e| e.into_inner());
        let mut sess_map = self
            .shared
            .session_active_tabs
            .write()
            .unwrap_or_else(|e| e.into_inner());
        let mut active = self
            .shared
            .active_tab_id
            .write()
            .unwrap_or_else(|e| e.into_inner());

        if let Some(prev_id) = active.as_ref()
            && tabs
                .get(prev_id)
                .is_some_and(|r| r.session_key == *cur_session)
        {
            sess_map.insert(cur_session.clone(), prev_id.clone());
        }

        *cur_session = target.clone();
        let next_active = sess_map
            .get(&target)
            .filter(|id| tabs.get(*id).is_some_and(|r| r.session_key == target))
            .cloned()
            .or_else(|| {
                order
                    .iter()
                    .find(|id| tabs.get(*id).is_some_and(|r| r.session_key == target))
                    .cloned()
            });

        match &next_active {
            Some(id) => {
                sess_map.insert(target.clone(), id.clone());
                if let Some(rec) = tabs.get_mut(id) {
                    rec.last_used_ms = used_ms;
                }
            }
            None => {
                sess_map.remove(&target);
            }
        }
        *active = next_active.clone();

        let list = order
            .iter()
            .filter_map(|id| {
                tabs.get(id)
                    .filter(|r| r.session_key == target)
                    .map(|r| r.info.clone())
            })
            .collect();
        (list, next_active)
    }

    pub fn migrate_session(
        &self,
        from_key: &str,
        to_key: &str,
    ) -> (Vec<BrowserTabInfo>, Option<String>) {
        let from = normalize_session_key(Some(from_key));
        let to = normalize_session_key(Some(to_key));
        if from == to {
            return (
                self.list_tabs_for_session(Some(&to)),
                self.active_tab_id_for_session(&to),
            );
        }

        let order = self
            .shared
            .tab_order
            .read()
            .unwrap_or_else(|e| e.into_inner());
        let mut tabs = self.shared.tabs.write().unwrap_or_else(|e| e.into_inner());
        let mut cur_session = self
            .shared
            .active_session_key
            .write()
            .unwrap_or_else(|e| e.into_inner());
        let mut sess_map = self
            .shared
            .session_active_tabs
            .write()
            .unwrap_or_else(|e| e.into_inner());
        let mut active = self
            .shared
            .active_tab_id
            .write()
            .unwrap_or_else(|e| e.into_inner());

        let mut first_moved: Option<String> = None;
        for id in order.iter() {
            if let Some(rec) = tabs.get_mut(id)
                && rec.session_key == from
            {
                rec.session_key = to.clone();
                rec.info.session_key = Some(to.clone());
                if first_moved.is_none() {
                    first_moved = Some(id.clone());
                }
            }
        }

        let was_active_from = *cur_session == from;
        if was_active_from {
            *cur_session = to.clone();
        }

        let moved_active = sess_map.remove(&from).or(first_moved);
        let existing_to_valid = sess_map
            .get(&to)
            .is_some_and(|id| tabs.get(id).is_some_and(|r| r.session_key == to));

        if let Some(ref moved_id) = moved_active
            && (was_active_from || !existing_to_valid)
            && tabs.get(moved_id).is_some_and(|r| r.session_key == to)
        {
            sess_map.insert(to.clone(), moved_id.clone());
        }

        let to_active = sess_map
            .get(&to)
            .filter(|id| tabs.get(*id).is_some_and(|r| r.session_key == to))
            .cloned()
            .or_else(|| {
                order
                    .iter()
                    .find(|id| tabs.get(*id).is_some_and(|r| r.session_key == to))
                    .cloned()
            });

        if let Some(ref id) = to_active {
            sess_map.insert(to.clone(), id.clone());
        } else {
            sess_map.remove(&to);
        }
        if *cur_session == to {
            *active = to_active.clone();
        }

        let list = order
            .iter()
            .filter_map(|id| {
                tabs.get(id)
                    .filter(|r| r.session_key == to)
                    .map(|r| r.info.clone())
            })
            .collect();
        drop(active);
        drop(sess_map);
        drop(cur_session);
        drop(tabs);
        drop(order);

        if let Ok(mut snap) = self.shared.sleep_snapshot_urls.lock() {
            for (sk, _) in snap.iter_mut() {
                if *sk == from {
                    *sk = to.clone();
                }
            }
        }
        (list, to_active)
    }

    pub fn get_tab_info(&self, tab_id: &str) -> Option<BrowserTabInfo> {
        self.shared
            .tabs
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .get(tab_id)
            .map(|r| r.info.clone())
    }

    fn select_cross_session_lru_victim(&self, target_session: &str) -> Option<String> {
        let order = self
            .shared
            .tab_order
            .read()
            .unwrap_or_else(|e| e.into_inner());
        let tabs = self.shared.tabs.read().unwrap_or_else(|e| e.into_inner());
        if tabs.len() < MAX_BROWSER_TABS {
            return None;
        }
        order
            .iter()
            .filter_map(|id| tabs.get(id).map(|rec| (id, rec)))
            .filter(|(_, rec)| rec.session_key != target_session)
            .min_by_key(|(_, rec)| rec.last_used_ms)
            .map(|(id, _)| id.clone())
    }

    fn remove_tab_state(&self, tab_id: &str) -> Option<(TabRecord, String)> {
        let mut order = self
            .shared
            .tab_order
            .write()
            .unwrap_or_else(|e| e.into_inner());
        let mut tabs = self.shared.tabs.write().unwrap_or_else(|e| e.into_inner());
        let rec = tabs.remove(tab_id)?;
        let removed_session = rec.session_key.clone();
        order.retain(|id| id != tab_id);

        let cur_session = self
            .shared
            .active_session_key
            .read()
            .unwrap_or_else(|e| e.into_inner());
        let mut sess_map = self
            .shared
            .session_active_tabs
            .write()
            .unwrap_or_else(|e| e.into_inner());
        let mut active = self
            .shared
            .active_tab_id
            .write()
            .unwrap_or_else(|e| e.into_inner());

        let fallback_in_session = order
            .iter()
            .find(|id| tabs.get(*id).is_some_and(|r| r.session_key == removed_session))
            .cloned();

        let next_for_removed_session =
            if sess_map.get(&removed_session).map(String::as_str) == Some(tab_id) {
                match &fallback_in_session {
                    Some(id) => {
                        sess_map.insert(removed_session.clone(), id.clone());
                        Some(id.clone())
                    }
                    None => {
                        sess_map.remove(&removed_session);
                        None
                    }
                }
            } else {
                let still_valid = sess_map.get(&removed_session).is_some_and(|id| {
                    tabs.get(id)
                        .is_some_and(|r| r.session_key == removed_session)
                });
                if still_valid {
                    sess_map.get(&removed_session).cloned()
                } else if let Some(id) = &fallback_in_session {
                    sess_map.insert(removed_session.clone(), id.clone());
                    Some(id.clone())
                } else {
                    sess_map.remove(&removed_session);
                    None
                }
            };

        if active.as_deref() == Some(tab_id) {
            if *cur_session == removed_session {
                *active = next_for_removed_session;
            } else {
                *active = sess_map
                    .get(cur_session.as_str())
                    .filter(|id| tabs.get(*id).is_some_and(|r| r.session_key == *cur_session))
                    .cloned()
                    .or_else(|| {
                        order
                            .iter()
                            .find(|id| tabs.get(*id).is_some_and(|r| r.session_key == *cur_session))
                            .cloned()
                    });
            }
        }

        drop(active);
        drop(sess_map);
        drop(cur_session);
        drop(tabs);
        drop(order);

        self.shared
            .session_to_tab
            .write()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&rec.session_id);
        self.shared
            .target_to_tab
            .write()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&rec.info.target_id);

        Some((rec, removed_session))
    }

    pub async fn create_tab(
        &self,
        url: Option<&str>,
        viewport: Option<ViewportSpec>,
    ) -> Result<BrowserTabInfo> {
        self.create_tab_for_session(url, viewport, None).await
    }

    pub async fn create_tab_for_session(
        &self,
        url: Option<&str>,
        viewport: Option<ViewportSpec>,
        session_key: Option<&str>,
    ) -> Result<BrowserTabInfo> {
        self.mark_activity();
        let target_session = match session_key.map(str::trim).filter(|s| !s.is_empty()) {
            Some(s) => s.to_owned(),
            None => self.active_session_key(),
        };

        loop {
            let current_count = self
                .shared
                .tabs
                .read()
                .unwrap_or_else(|e| e.into_inner())
                .len();
            if current_count < MAX_BROWSER_TABS {
                break;
            }
            if let Some(victim_id) = self.select_cross_session_lru_victim(&target_session) {
                crate::logging::info(&format!(
                    "chrome browser LRU evicted cross-session tab={victim_id} to free quota for session={target_session}"
                ));
                let _ = self.close_tab(&victim_id).await;
                continue;
            }
            bail!("当前会话最多同时打开 {MAX_BROWSER_TABS} 个标签页，请先关闭不需要的标签页。");
        }

        let session = self.require_session().await?;
        let target_url = url
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("about:blank");

        let res = session
            .send_cdp(
                None,
                "Target.createTarget",
                json!({ "url": target_url }),
                DEFAULT_CDP_TIMEOUT,
            )
            .await?;
        let target_id = res
            .get("targetId")
            .and_then(Value::as_str)
            .context("Target.createTarget missing targetId")?;

        let (raw_ua, product) = self
            .shared
            .browser_version_info
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .clone();

        let info = self
            .attach_page_target(
                &session,
                target_id,
                target_url,
                "",
                &raw_ua,
                &product,
                viewport,
                Some(&target_session),
            )
            .await?;
        {
            let cur_session = self
                .shared
                .active_session_key
                .read()
                .unwrap_or_else(|e| e.into_inner());
            let mut sess_map = self
                .shared
                .session_active_tabs
                .write()
                .unwrap_or_else(|e| e.into_inner());
            let mut active = self
                .shared
                .active_tab_id
                .write()
                .unwrap_or_else(|e| e.into_inner());
            sess_map.insert(target_session.clone(), info.tab_id.clone());
            if *cur_session == target_session {
                *active = Some(info.tab_id.clone());
            }
        }
        Ok(info)
    }

    pub async fn close_tab(&self, tab_id: &str) -> Result<()> {
        self.mark_activity();
        let session = self.require_session().await?;
        let Some((rec, removed_session)) = self.remove_tab_state(tab_id) else {
            return Ok(());
        };
        let _ = session
            .send_cdp(
                None,
                "Target.closeTarget",
                json!({ "targetId": rec.info.target_id }),
                Duration::from_secs(5),
            )
            .await;
        if rec.picker_nonce.is_some() {
            let _ = self.shared.devtools_tx.send(DevtoolsEvent::PickerStateChanged {
                tab_id: tab_id.to_owned(),
                active: false,
            });
        }
        let _ = self.shared.devtools_tx.send(DevtoolsEvent::TabClosed {
            tab_id: tab_id.to_owned(),
            session_key: Some(removed_session),
        });
        Ok(())
    }

    pub fn is_element_picker_active(&self, tab_id: &str) -> bool {
        self.shared
            .tabs
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .get(tab_id)
            .is_some_and(|rec| rec.picker_nonce.is_some())
    }

    pub fn active_picker_tab_ids(&self) -> Vec<String> {
        self.shared
            .tabs
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .iter()
            .filter_map(|(id, rec)| rec.picker_nonce.as_ref().map(|_| id.clone()))
            .collect()
    }

    #[cfg(test)]
    pub(crate) fn insert_test_tab_for_session(&self, tab_id: &str, session_key: &str) {
        tests::insert_mock_chrome_tab(self, tab_id, session_key, 10);
    }

    pub async fn set_element_picker(&self, tab_id: &str, enabled: bool) -> Result<bool> {
        self.mark_activity();
        if enabled {
            let session = self.require_session().await?;
            let sid = self.tab_cdp_session_id(tab_id)?;
            let nonce = Uuid::new_v4().simple().to_string();
            {
                let mut tabs = self.shared.tabs.write().unwrap_or_else(|e| e.into_inner());
                let rec = tabs
                    .get_mut(tab_id)
                    .with_context(|| format!("找不到浏览器标签页：{tab_id}"))?;
                rec.picker_nonce = Some(nonce.clone());
            }
            let expr = build_picker_enable_script("cdp", Some(&nonce));
            if let Err(err) = session
                .send_cdp(
                    Some(&sid),
                    "Runtime.evaluate",
                    json!({ "expression": expr, "returnByValue": true }),
                    Duration::from_secs(5),
                )
                .await
            {
                let mut tabs = self.shared.tabs.write().unwrap_or_else(|e| e.into_inner());
                if let Some(rec) = tabs.get_mut(tab_id) {
                    rec.picker_nonce = None;
                }
                return Err(err);
            }
            let _ = self.shared.devtools_tx.send(DevtoolsEvent::PickerStateChanged {
                tab_id: tab_id.to_owned(),
                active: true,
            });
            Ok(true)
        } else {
            {
                let mut tabs = self.shared.tabs.write().unwrap_or_else(|e| e.into_inner());
                if let Some(rec) = tabs.get_mut(tab_id) {
                    rec.picker_nonce = None;
                }
            }
            if let Ok(session) = self.require_session().await
                && let Ok(sid) = self.tab_cdp_session_id(tab_id)
            {
                let expr = build_picker_disable_script(true);
                let _ = session
                    .send_cdp(
                        Some(&sid),
                        "Runtime.evaluate",
                        json!({ "expression": expr, "returnByValue": true }),
                        Duration::from_secs(3),
                    )
                    .await;
            }
            let _ = self.shared.devtools_tx.send(DevtoolsEvent::PickerStateChanged {
                tab_id: tab_id.to_owned(),
                active: false,
            });
            Ok(false)
        }
    }

    pub async fn activate_tab(&self, tab_id: &str) -> Result<BrowserTabInfo> {
        self.mark_activity();
        let session = self.require_session().await?;
        let used_ms = self.shared.next_activity_ms();
        let (target_id, info) = {
            let mut tabs = self.shared.tabs.write().unwrap_or_else(|e| e.into_inner());
            let cur_session = self
                .shared
                .active_session_key
                .read()
                .unwrap_or_else(|e| e.into_inner());
            let mut sess_map = self
                .shared
                .session_active_tabs
                .write()
                .unwrap_or_else(|e| e.into_inner());
            let mut active = self
                .shared
                .active_tab_id
                .write()
                .unwrap_or_else(|e| e.into_inner());
            let rec = tabs
                .get_mut(tab_id)
                .with_context(|| format!("找不到浏览器标签页：{tab_id}"))?;
            rec.last_used_ms = used_ms;
            let tab_session = rec.session_key.clone();
            sess_map.insert(tab_session.clone(), tab_id.to_owned());
            if *cur_session == tab_session {
                *active = Some(tab_id.to_owned());
            }
            (rec.info.target_id.clone(), rec.info.clone())
        };
        let _ = session
            .send_cdp(
                None,
                "Target.activateTarget",
                json!({ "targetId": target_id }),
                Duration::from_secs(5),
            )
            .await;
        Ok(info)
    }

    pub async fn navigate_tab(
        &self,
        tab_id: &str,
        action: &str,
        url: Option<&str>,
    ) -> Result<BrowserTabInfo> {
        self.mark_activity();
        let session = self.require_session().await?;
        let sid = self.tab_cdp_session_id(tab_id)?;

        match action.trim().to_ascii_lowercase().as_str() {
            "goto" | "" => {
                let target_url = url
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .context("Missing target URL for navigation")?;
                session
                    .send_cdp(
                        Some(&sid),
                        "Page.navigate",
                        json!({ "url": target_url }),
                        DEFAULT_CDP_TIMEOUT,
                    )
                    .await?;
            }
            "reload" => {
                session
                    .send_cdp(Some(&sid), "Page.reload", json!({}), DEFAULT_CDP_TIMEOUT)
                    .await?;
            }
            "stop" => {
                session
                    .send_cdp(
                        Some(&sid),
                        "Page.stopLoading",
                        json!({}),
                        Duration::from_secs(5),
                    )
                    .await?;
            }
            "back" | "forward" => {
                let hist = session
                    .send_cdp(
                        Some(&sid),
                        "Page.getNavigationHistory",
                        json!({}),
                        Duration::from_secs(5),
                    )
                    .await?;
                let cur_idx = hist
                    .get("currentIndex")
                    .and_then(Value::as_i64)
                    .unwrap_or(0);
                let entries = hist
                    .get("entries")
                    .and_then(Value::as_array)
                    .cloned()
                    .unwrap_or_default();
                let next_idx = if action == "back" {
                    cur_idx - 1
                } else {
                    cur_idx + 1
                };
                if next_idx >= 0
                    && (next_idx as usize) < entries.len()
                    && let Some(entry_id) = entries[next_idx as usize].get("id").and_then(Value::as_i64)
                {
                    session
                        .send_cdp(
                            Some(&sid),
                            "Page.navigateToHistoryEntry",
                            json!({ "entryId": entry_id }),
                            DEFAULT_CDP_TIMEOUT,
                        )
                        .await?;
                }
            }
            other => bail!("Unsupported browser navigation action '{other}'."),
        }

        if let Some(rec) = self
            .shared
            .tabs
            .write()
            .unwrap_or_else(|e| e.into_inner())
            .get_mut(tab_id)
        {
            rec.last_used_ms = self.shared.next_activity_ms();
        }
        self.refresh_tab_nav_flags(tab_id).await;
        self.get_tab_info(tab_id)
            .with_context(|| format!("找不到浏览器标签页：{tab_id}"))
    }

    async fn refresh_tab_nav_flags(&self, tab_id: &str) {
        let Ok(session) = self.require_session().await else {
            return;
        };
        let Ok(sid) = self.tab_cdp_session_id(tab_id) else {
            return;
        };
        if let Ok(hist) = session
            .send_cdp(
                Some(&sid),
                "Page.getNavigationHistory",
                json!({}),
                Duration::from_secs(3),
            )
            .await
        {
            let cur = hist.get("currentIndex").and_then(Value::as_i64).unwrap_or(0);
            let len = hist
                .get("entries")
                .and_then(Value::as_array)
                .map(|a| a.len() as i64)
                .unwrap_or(0);
            let updated = {
                let mut tabs = self.shared.tabs.write().unwrap_or_else(|e| e.into_inner());
                tabs.get_mut(tab_id).map(|rec| {
                    rec.info.can_go_back = cur > 0;
                    rec.info.can_go_forward = cur + 1 < len;
                    rec.info.clone()
                })
            };
            if let Some(tab) = updated {
                let _ = self
                    .shared
                    .devtools_tx
                    .send(DevtoolsEvent::TabUpdated { tab });
            }
        }
    }

    pub async fn resize_tab(&self, tab_id: &str, viewport: ViewportSpec) -> Result<BrowserTabInfo> {
        self.mark_activity();
        let session = self.require_session().await?;
        let sid = self.tab_cdp_session_id(tab_id)?;
        let width = viewport.width.clamp(320, 3840);
        let height = viewport.height.clamp(240, 2160);
        let dpr_x100 = viewport.dpr_x100.clamp(100, 200);

        session
            .send_cdp(
                Some(&sid),
                "Emulation.setDeviceMetricsOverride",
                json!({
                    "width": width,
                    "height": height,
                    "deviceScaleFactor": (dpr_x100 as f64) / 100.0,
                    "mobile": viewport.mobile,
                }),
                DEFAULT_CDP_TIMEOUT,
            )
            .await?;
        let _ = session
            .send_cdp(
                Some(&sid),
                "Emulation.setTouchEmulationEnabled",
                json!({ "enabled": viewport.mobile }),
                Duration::from_secs(5),
            )
            .await;

        let updated = {
            let mut tabs = self.shared.tabs.write().unwrap_or_else(|e| e.into_inner());
            let rec = tabs
                .get_mut(tab_id)
                .with_context(|| format!("找不到浏览器标签页：{tab_id}"))?;
            rec.info.viewport_width = width;
            rec.info.viewport_height = height;
            rec.info.dpr_x100 = dpr_x100;
            rec.info.mobile = viewport.mobile;
            rec.info.clone()
        };
        let _ = self.shared.devtools_tx.send(DevtoolsEvent::TabUpdated {
            tab: updated.clone(),
        });
        Ok(updated)
    }

    pub async fn dispatch_mouse(&self, tab_id: &str, input: MouseDispatchInput) -> Result<()> {
        self.mark_activity();
        let session = self.require_session().await?;
        let sid = self.tab_cdp_session_id(tab_id)?;
        session
            .send_cdp(
                Some(&sid),
                "Input.dispatchMouseEvent",
                json!({
                    "type": input.event_type,
                    "x": input.x,
                    "y": input.y,
                    "button": input.button,
                    "clickCount": input.click_count,
                    "modifiers": input.modifiers,
                }),
                Duration::from_secs(5),
            )
            .await?;
        Ok(())
    }

    pub async fn dispatch_wheel(
        &self,
        tab_id: &str,
        x: f64,
        y: f64,
        delta_x: f64,
        delta_y: f64,
        modifiers: i32,
    ) -> Result<()> {
        self.mark_activity();
        let session = self.require_session().await?;
        let sid = self.tab_cdp_session_id(tab_id)?;
        session
            .send_cdp(
                Some(&sid),
                "Input.dispatchMouseEvent",
                json!({
                    "type": "mouseWheel",
                    "x": x,
                    "y": y,
                    "deltaX": delta_x,
                    "deltaY": delta_y,
                    "modifiers": modifiers,
                }),
                Duration::from_secs(5),
            )
            .await?;
        Ok(())
    }

    pub async fn dispatch_key(&self, tab_id: &str, input: KeyDispatchInput) -> Result<()> {
        self.mark_activity();
        let session = self.require_session().await?;
        let sid = self.tab_cdp_session_id(tab_id)?;

        // Cross-OS semantic commands (e.g. company macOS Cmd+A -> home Linux/Windows Ctrl+A).
        if let Some(cmd_name) = input.semantic_command.as_deref() {
            let mut params = json!({
                "type": input.event_type,
                "key": input.key,
                "code": input.code,
                "modifiers": input.modifiers,
                "commands": [cmd_name],
            });
            if let Some(vk) = input.windows_virtual_key_code {
                params["windowsVirtualKeyCode"] = json!(vk);
                params["nativeVirtualKeyCode"] = json!(vk);
            }
            session
                .send_cdp(
                    Some(&sid),
                    "Input.dispatchKeyEvent",
                    params,
                    Duration::from_secs(5),
                )
                .await?;
            return Ok(());
        }

        let mut params = json!({
            "type": input.event_type,
            "key": input.key,
            "code": input.code,
            "modifiers": input.modifiers,
        });
        if let Some(t) = input.text {
            params["text"] = Value::String(t.clone());
            params["unmodifiedText"] = Value::String(t);
        }
        if let Some(vk) = input.windows_virtual_key_code {
            params["windowsVirtualKeyCode"] = json!(vk);
            params["nativeVirtualKeyCode"] = json!(vk);
        }
        session
            .send_cdp(
                Some(&sid),
                "Input.dispatchKeyEvent",
                params,
                Duration::from_secs(5),
            )
            .await?;
        Ok(())
    }

    pub async fn insert_text(&self, tab_id: &str, text: &str) -> Result<()> {
        self.mark_activity();
        let session = self.require_session().await?;
        let sid = self.tab_cdp_session_id(tab_id)?;
        session
            .send_cdp(
                Some(&sid),
                "Input.insertText",
                json!({ "text": text }),
                Duration::from_secs(5),
            )
            .await?;
        Ok(())
    }

    /// Executes copy/cut/paste clipboard semantics inside the target tab without reading host clipboard.
    pub async fn clipboard_action(
        &self,
        tab_id: &str,
        op: &str,
        text: Option<&str>,
    ) -> Result<Option<String>> {
        self.mark_activity();
        let session = self.require_session().await?;
        let sid = self.tab_cdp_session_id(tab_id)?;
        match op.trim().to_ascii_lowercase().as_str() {
            "paste" => {
                if let Some(t) = text {
                    session
                        .send_cdp(
                            Some(&sid),
                            "Input.insertText",
                            json!({ "text": t }),
                            Duration::from_secs(5),
                        )
                        .await?;
                }
                Ok(None)
            }
            "copy" | "cut" => {
                let expr = if op == "cut" {
                    r#"(() => {
                        const el = document.activeElement;
                        if (el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA')) {
                            const start = el.selectionStart ?? 0;
                            const end = el.selectionEnd ?? 0;
                            const selected = el.value.slice(start, end);
                            if (selected) {
                                el.setRangeText('', start, end, 'start');
                                el.dispatchEvent(new Event('input', { bubbles: true }));
                            }
                            return selected;
                        }
                        const sel = window.getSelection();
                        const text = sel ? sel.toString() : '';
                        if (text) { try { document.execCommand('delete'); } catch (_) {} }
                        return text;
                    })()"#
                } else {
                    r#"(() => {
                        const el = document.activeElement;
                        if (el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA')) {
                            return el.value.slice(el.selectionStart ?? 0, el.selectionEnd ?? 0);
                        }
                        const sel = window.getSelection();
                        return sel ? sel.toString() : '';
                    })()"#
                };
                let res = session
                    .send_cdp(
                        Some(&sid),
                        "Runtime.evaluate",
                        json!({ "expression": expr, "returnByValue": true }),
                        Duration::from_secs(5),
                    )
                    .await?;
                let selected = res
                    .pointer("/result/value")
                    .and_then(Value::as_str)
                    .map(str::to_owned);
                Ok(selected)
            }
            other => bail!("Unsupported clipboard op '{other}'."),
        }
    }

    pub async fn start_screencast(
        &self,
        tab_id: &str,
        format: &str,
        quality: u8,
        max_width: u32,
        max_height: u32,
        every_nth_frame: u32,
    ) -> Result<()> {
        self.mark_activity();
        // Enforce single active screencast across all tabs to keep CPU/memory low.
        self.stop_all_screencasts().await;

        let session = self.require_session().await?;
        let sid = self.tab_cdp_session_id(tab_id)?;
        let cdp_format = if format.eq_ignore_ascii_case("png") {
            "png"
        } else {
            "jpeg"
        };
        session
            .send_cdp(
                Some(&sid),
                "Page.startScreencast",
                json!({
                    "format": cdp_format,
                    "quality": quality.clamp(20, 100),
                    "maxWidth": max_width.clamp(320, 2560),
                    "maxHeight": max_height.clamp(240, 1600),
                    "everyNthFrame": every_nth_frame.max(1),
                }),
                DEFAULT_CDP_TIMEOUT,
            )
            .await?;

        if let Some(rec) = self
            .shared
            .tabs
            .write()
            .unwrap_or_else(|e| e.into_inner())
            .get_mut(tab_id)
        {
            rec.screencast_active = true;
        }
        Ok(())
    }

    pub async fn stop_screencast(&self, tab_id: &str) -> Result<()> {
        let Ok(session) = self.require_session().await else {
            return Ok(());
        };
        let Ok(sid) = self.tab_cdp_session_id(tab_id) else {
            return Ok(());
        };
        let _ = session
            .send_cdp(
                Some(&sid),
                "Page.stopScreencast",
                json!({}),
                Duration::from_secs(3),
            )
            .await;
        if let Some(rec) = self
            .shared
            .tabs
            .write()
            .unwrap_or_else(|e| e.into_inner())
            .get_mut(tab_id)
        {
            rec.screencast_active = false;
        }
        Ok(())
    }

    pub async fn stop_all_screencasts(&self) {
        let active_tabs: Vec<String> = {
            let tabs = self.shared.tabs.read().unwrap_or_else(|e| e.into_inner());
            tabs.iter()
                .filter(|(_, rec)| rec.screencast_active)
                .map(|(id, _)| id.clone())
                .collect()
        };
        for tab_id in active_tabs {
            let _ = self.stop_screencast(&tab_id).await;
        }
    }

    pub async fn ack_screencast_frame(&self, tab_id: &str, cdp_session_id: u32) -> Result<()> {
        let session = self.require_session().await?;
        let sid = self.tab_cdp_session_id(tab_id)?;
        session
            .send_cdp(
                Some(&sid),
                "Page.screencastFrameAck",
                json!({ "sessionId": cdp_session_id }),
                Duration::from_secs(3),
            )
            .await?;
        Ok(())
    }

    pub async fn capture_screenshot(
        &self,
        tab_id: &str,
        format: &str,
        quality: u8,
        full_page: bool,
    ) -> Result<String> {
        self.mark_activity();
        let session = self.require_session().await?;
        let sid = self.tab_cdp_session_id(tab_id)?;
        let fmt = match format.trim().to_ascii_lowercase().as_str() {
            "png" => "png",
            "jpeg" | "jpg" => "jpeg",
            _ => "webp",
        };
        let mut params = json!({
            "format": fmt,
            "captureBeyondViewport": full_page,
        });
        if fmt != "png" {
            params["quality"] = json!(quality.clamp(20, 100));
        }
        let res = session
            .send_cdp(
                Some(&sid),
                "Page.captureScreenshot",
                params,
                DEFAULT_CDP_TIMEOUT,
            )
            .await?;
        res.get("data")
            .and_then(Value::as_str)
            .map(str::to_owned)
            .context("Page.captureScreenshot response missing data")
    }

    /// Low-level escape hatch allowing MCP tools (`Accessibility`, `DOM`, `Runtime`) to query a tab.
    pub async fn send_tab_cdp(
        &self,
        tab_id: &str,
        method: &str,
        params: Value,
    ) -> Result<Value> {
        self.mark_activity();
        let session = self.require_session().await?;
        let sid = self.tab_cdp_session_id(tab_id)?;
        session
            .send_cdp(Some(&sid), method, params, DEFAULT_CDP_TIMEOUT)
            .await
    }

    pub fn console_entries(
        &self,
        tab_id: &str,
        level_filter: Option<&str>,
        since_seq: u64,
        limit: usize,
    ) -> Vec<ConsoleEntry> {
        let tabs = self.shared.tabs.read().unwrap_or_else(|e| e.into_inner());
        let Some(rec) = tabs.get(tab_id) else {
            return Vec::new();
        };
        let lvl = level_filter
            .map(|s| s.trim().to_ascii_lowercase())
            .filter(|s| !s.is_empty() && s != "all");
        let max_items = limit.clamp(1, CONSOLE_BUFFER_CAP);
        let filtered: Vec<ConsoleEntry> = rec
            .console_logs
            .iter()
            .filter(|e| e.seq > since_seq)
            .filter(|e| {
                lvl.as_deref()
                    .is_none_or(|want| e.level.eq_ignore_ascii_case(want))
            })
            .cloned()
            .collect();
        let start = filtered.len().saturating_sub(max_items);
        filtered[start..].to_vec()
    }

    pub fn network_entries(
        &self,
        tab_id: &str,
        url_filter: Option<&str>,
        status_filter: Option<u16>,
        limit: usize,
    ) -> Vec<NetworkEntry> {
        let tabs = self.shared.tabs.read().unwrap_or_else(|e| e.into_inner());
        let Some(rec) = tabs.get(tab_id) else {
            return Vec::new();
        };
        let url_needle = url_filter
            .map(|s| s.trim().to_ascii_lowercase())
            .filter(|s| !s.is_empty());
        let max_items = limit.clamp(1, NETWORK_BUFFER_CAP);
        let filtered: Vec<NetworkEntry> = rec
            .network_entries
            .iter()
            .filter(|e| {
                url_needle
                    .as_deref()
                    .is_none_or(|needle| e.url.to_ascii_lowercase().contains(needle))
            })
            .filter(|e| status_filter.is_none_or(|want| e.status == Some(want)))
            .cloned()
            .collect();
        let start = filtered.len().saturating_sub(max_items);
        filtered[start..].to_vec()
    }

    pub async fn get_network_response_body(
        &self,
        tab_id: &str,
        request_id: &str,
        max_bytes: usize,
    ) -> Result<NetworkBodyResult> {
        self.mark_activity();
        let session = self.require_session().await?;
        let sid = self.tab_cdp_session_id(tab_id)?;
        let res = session
            .send_cdp(
                Some(&sid),
                "Network.getResponseBody",
                json!({ "requestId": request_id }),
                Duration::from_secs(10),
            )
            .await?;

        let raw_body = res
            .get("body")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_owned();
        let base64_encoded = res
            .get("base64Encoded")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let total_bytes = raw_body.len();
        let cap = max_bytes.clamp(1024, MAX_RESPONSE_BODY_BYTES);
        let (body, truncated) = if raw_body.len() > cap {
            let mut end = cap;
            while end > 0 && !raw_body.is_char_boundary(end) {
                end -= 1;
            }
            (raw_body[..end].to_owned(), true)
        } else {
            (raw_body, false)
        };

        Ok(NetworkBodyResult {
            request_id: request_id.to_owned(),
            body,
            base64_encoded,
            truncated,
            total_bytes,
        })
    }

    fn collect_sleep_snapshot(&self) -> Vec<(String, String)> {
        self.list_all_tabs()
            .into_iter()
            .filter(|t| !t.url.is_empty() && t.url != "about:blank")
            .map(|t| (normalize_session_key(t.session_key.as_deref()), t.url))
            .collect()
    }

    /// Gracefully puts Chrome to sleep (`Browser.close`, 3s timeout -> kill) while snapshotting tab URLs.
    pub async fn sleep_now(&self) -> Result<()> {
        let snapshot = self.collect_sleep_snapshot();
        *self
            .shared
            .sleep_snapshot_urls
            .lock()
            .unwrap_or_else(|e| e.into_inner()) = snapshot;

        let live = self.shared.session.lock().await.take();
        if let Some(sess) = live {
            self.teardown_live_session(sess, Duration::from_secs(3))
                .await;
        }
        self.shared.clear_tabs_state();
        self.shared.set_lifecycle(BrowserLifecycleState::Sleeping);
        Ok(())
    }

    /// Gracefully shuts down Chrome on app exit (`RunEvent::Exit`) or full profile reset.
    pub async fn shutdown(&self, grace: Duration) -> Result<()> {
        let live = self.shared.session.lock().await.take();
        if let Some(sess) = live {
            self.teardown_live_session(sess, grace).await;
        }
        self.shared.clear_tabs_state();
        self.shared.set_lifecycle(BrowserLifecycleState::Stopped);
        Ok(())
    }

    async fn teardown_live_session(&self, session: Arc<LiveSession>, grace: Duration) {
        // Ask Chromium to flush SQLite Cookies/Storage cleanly first.
        let _ = session
            .send_cdp(
                None,
                "Browser.close",
                json!({}),
                grace.min(Duration::from_millis(800)),
            )
            .await;

        if let Some(mut child) = session.child.lock().await.take()
            && timeout(grace, child.wait()).await.is_err()
        {
            let _ = child.kill().await;
            let _ = child.wait().await;
        }
        session.dispatch_task.abort();
        for task in &session._transport_tasks {
            task.abort();
        }
        let mut pending = session.pending.lock().unwrap_or_else(|e| e.into_inner());
        for (_, waiter) in pending.drain() {
            let _ = waiter.send(Err(anyhow!("Browser session closed")));
        }
    }

    /// Clears either disposable caches (`cache`, preserving cookies/login state) or the entire profile (`all`).
    pub async fn clear_profile(&self, mode: ProfileClearMode) -> Result<ProfileClearResult> {
        let before = {
            let dir = self.profile_dir.clone();
            tokio::task::spawn_blocking(move || super::runtime::dir_size_bytes_sync(&dir))
                .await
                .unwrap_or(0)
        };

        match mode {
            ProfileClearMode::Cache => {
                let cache_subdirs = [
                    "Cache",
                    "Code Cache",
                    "GPUCache",
                    "GrShaderCache",
                    "GraphiteDawnCache",
                    "ShaderCache",
                    "Default/Cache",
                    "Default/Code Cache",
                    "Default/GPUCache",
                    "Default/Service Worker/CacheStorage",
                ];
                for rel in cache_subdirs {
                    let target = self.profile_dir.join(rel);
                    if fs::try_exists(&target).await.unwrap_or(false) {
                        let _ = fs::remove_dir_all(&target).await;
                    }
                }
            }
            ProfileClearMode::All => {
                self.shutdown(Duration::from_secs(3)).await?;
                if fs::try_exists(&self.profile_dir).await.unwrap_or(false) {
                    fs::remove_dir_all(&self.profile_dir).await?;
                }
                fs::create_dir_all(&self.profile_dir).await?;
                #[cfg(unix)]
                {
                    use std::os::unix::fs::PermissionsExt;
                    let _ = fs::set_permissions(
                        &self.profile_dir,
                        std::fs::Permissions::from_mode(0o700),
                    )
                    .await;
                }
            }
        }

        let after = {
            let dir = self.profile_dir.clone();
            tokio::task::spawn_blocking(move || super::runtime::dir_size_bytes_sync(&dir))
                .await
                .unwrap_or(0)
        };

        Ok(ProfileClearResult {
            mode,
            cleared_bytes: before.saturating_sub(after),
            remaining_bytes: after,
        })
    }
}

/// RAII guard tracking active MCP calls so idle sleep never interrupts an in-flight tool call.
pub struct McpActivityGuard {
    shared: Arc<SharedBrowserState>,
}

impl Drop for McpActivityGuard {
    fn drop(&mut self) {
        self.shared.in_flight_mcp.fetch_sub(1, Ordering::Relaxed);
        self.shared.touch_activity();
    }
}

async fn run_cdp_incoming_loop(
    mut incoming_rx: mpsc::UnboundedReceiver<String>,
    outgoing_tx: mpsc::UnboundedSender<String>,
    next_id: Arc<AtomicU64>,
    pending: Arc<StdMutex<HashMap<u64, oneshot::Sender<Result<Value>>>>>,
    shared: Arc<SharedBrowserState>,
) {
    while let Some(raw) = incoming_rx.recv().await {
        let Ok(msg) = serde_json::from_str::<Value>(&raw) else {
            continue;
        };

        // 1. Response to a pending CDP request.
        if let Some(id) = msg.get("id").and_then(Value::as_u64) {
            let waiter = pending
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .remove(&id);
            if let Some(tx) = waiter {
                if let Some(err) = msg.get("error") {
                    let message = err
                        .get("message")
                        .and_then(Value::as_str)
                        .unwrap_or("Unknown CDP error");
                    let _ = tx.send(Err(anyhow!("CDP error: {message}")));
                } else {
                    let _ = tx.send(Ok(msg.get("result").cloned().unwrap_or(json!({}))));
                }
            }
            continue;
        }

        // 2. Unsolicited CDP Event.
        let Some(method) = msg.get("method").and_then(Value::as_str) else {
            continue;
        };
        let session_id = msg
            .get("sessionId")
            .and_then(Value::as_str)
            .map(str::to_owned);
        let params = msg.get("params").cloned().unwrap_or(json!({}));

        // Fast-path L3 Fetch interception (blocks 302 redirects, subresources, iframes, popups
        // attempting SSRF / cloud metadata / host control-plane ports / dangerous schemes).
        if method == "Fetch.requestPaused" {
            if let Some(request_id) = params.get("requestId").and_then(Value::as_str).map(str::to_owned)
            {
                let req_url = params
                    .pointer("/request/url")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_owned();
                let resource_type = params
                    .get("resourceType")
                    .and_then(Value::as_str)
                    .map(str::to_owned);
                let sid = session_id.clone();
                let out_tx = outgoing_tx.clone();
                let nid = Arc::clone(&next_id);
                let pend = Arc::clone(&pending);
                let shared_ref = Arc::clone(&shared);
                tokio::spawn(async move {
                    let decision = decide_fetch_request_action(
                        &shared_ref.security,
                        &SystemDnsResolver,
                        &req_url,
                        resource_type.as_deref(),
                    )
                    .await;
                    match decision {
                        FetchInterceptDecision::Allow => {
                            let _ = send_cdp_raw(
                                &out_tx,
                                &nid,
                                &pend,
                                sid.as_deref(),
                                "Fetch.continueRequest",
                                json!({ "requestId": request_id }),
                                Duration::from_secs(5),
                            )
                            .await;
                        }
                        FetchInterceptDecision::Block(reason) => {
                            let _ = send_cdp_raw(
                                &out_tx,
                                &nid,
                                &pend,
                                sid.as_deref(),
                                "Fetch.failRequest",
                                json!({
                                    "requestId": request_id,
                                    "errorReason": "BlockedByClient",
                                }),
                                Duration::from_secs(5),
                            )
                            .await;
                            if let Some(s) = sid.as_deref()
                                && let Some(tab_id) = shared_ref
                                    .session_to_tab
                                    .read()
                                    .unwrap_or_else(|e| e.into_inner())
                                    .get(s)
                                    .cloned()
                            {
                                push_console_to_tab(
                                    &shared_ref,
                                    &tab_id,
                                    ConsoleEntry {
                                        seq: 0,
                                        tab_id: tab_id.clone(),
                                        level: "error".to_owned(),
                                        text: format!("[L3 安全拦截] 已阻断请求 {req_url}：{reason}"),
                                        source_url: Some(req_url),
                                        line_number: None,
                                        stack_frames: Vec::new(),
                                        timestamp_ms: now_epoch_ms(),
                                    },
                                );
                            }
                        }
                    }
                });
            }
            continue;
        }

        // Fast-path Screencast frame dispatch without cloning big base64 payloads into broadcast.
        if method == "Page.screencastFrame" {
            if let Some(sid) = session_id.as_deref()
                && let Some(tab_id) = shared
                    .session_to_tab
                    .read()
                    .unwrap_or_else(|e| e.into_inner())
                    .get(sid)
                    .cloned()
                && let Some(data_b64) = params.get("data").and_then(Value::as_str)
            {
                let cdp_session_id = params
                    .get("sessionId")
                    .and_then(Value::as_u64)
                    .unwrap_or(0)
                    .min(u32::MAX as u64) as u32;
                let device_width = params
                    .pointer("/metadata/deviceWidth")
                    .and_then(Value::as_u64)
                    .unwrap_or(1280)
                    .min(u16::MAX as u64) as u16;
                let device_height = params
                    .pointer("/metadata/deviceHeight")
                    .and_then(Value::as_u64)
                    .unwrap_or(800)
                    .min(u16::MAX as u64) as u16;
                let sink = shared
                    .screencast_sink
                    .read()
                    .unwrap_or_else(|e| e.into_inner())
                    .clone();
                if let Some(cb) = sink {
                    cb(RawScreencastFrame {
                        tab_id,
                        data_base64: data_b64.to_owned(),
                        cdp_session_id,
                        device_width,
                        device_height,
                        timestamp_ms: now_epoch_ms(),
                    });
                }
            }
            continue;
        }

        handle_cdp_state_event(&shared, session_id.as_deref(), method, &params);

        // Immediately arm Fetch L3 interception on every auto-attached popup/iframe/worker target
        // and release `waitForDebuggerOnStart` so no target can race past L3 or stall paused.
        if method == "Target.attachedToTarget"
            && let Some(new_sid) = params.get("sessionId").and_then(Value::as_str).map(str::to_owned)
        {
            let target_type = params
                .pointer("/targetInfo/type")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_owned();
            let waiting = params
                .get("waitingForDebugger")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let out_tx = outgoing_tx.clone();
            let nid = Arc::clone(&next_id);
            let pend = Arc::clone(&pending);
            let shared_ref = Arc::clone(&shared);
            tokio::spawn(async move {
                if target_type == "page" {
                    for domain in [
                        "Page.enable",
                        "Runtime.enable",
                        "Log.enable",
                        "Network.enable",
                        "DOM.enable",
                    ] {
                        let _ = send_cdp_raw(
                            &out_tx,
                            &nid,
                            &pend,
                            Some(&new_sid),
                            domain,
                            json!({}),
                            Duration::from_secs(5),
                        )
                        .await;
                    }
                    let (raw_ua, product) = shared_ref
                        .browser_version_info
                        .read()
                        .unwrap_or_else(|e| e.into_inner())
                        .clone();
                    if !raw_ua.is_empty() {
                        let ua_override = build_user_agent_override(&raw_ua, &product, false);
                        let _ = send_cdp_raw(
                            &out_tx,
                            &nid,
                            &pend,
                            Some(&new_sid),
                            "Emulation.setUserAgentOverride",
                            ua_override,
                            Duration::from_secs(5),
                        )
                        .await;
                    }
                }
                if matches!(
                    target_type.as_str(),
                    "page" | "iframe" | "worker" | "shared_worker" | "service_worker"
                ) {
                    let _ = send_cdp_raw(
                        &out_tx,
                        &nid,
                        &pend,
                        Some(&new_sid),
                        "Fetch.enable",
                        json!({ "patterns": [{ "urlPattern": "*", "requestStage": "Request" }] }),
                        Duration::from_secs(5),
                    )
                    .await;
                }
                if waiting {
                    let _ = send_cdp_raw(
                        &out_tx,
                        &nid,
                        &pend,
                        Some(&new_sid),
                        "Runtime.runIfWaitingForDebugger",
                        json!({}),
                        Duration::from_secs(5),
                    )
                    .await;
                }
            });
        }

        let _ = shared.cdp_events_tx.send(CdpEvent {
            session_id,
            method: method.to_owned(),
            params,
        });
    }

    // Transport EOF => Chrome exited or crashed. Fail all pending requests & update state.
    {
        let mut map = pending.lock().unwrap_or_else(|e| e.into_inner());
        for (_, tx) in map.drain() {
            let _ = tx.send(Err(anyhow!("Chrome CDP transport disconnected")));
        }
    }
    let current = shared
        .lifecycle
        .read()
        .unwrap_or_else(|e| e.into_inner())
        .clone();
    if !matches!(
        current,
        BrowserLifecycleState::Sleeping | BrowserLifecycleState::Stopped
    ) {
        shared.session.lock().await.take();
        shared.clear_tabs_state();
        shared.set_lifecycle(BrowserLifecycleState::Stopped);
    }
}

#[derive(Debug, PartialEq, Eq)]
enum SleepRestoreAction {
    NavigateInitial { tab_id: String, url: String },
    CreateInSession { session_key: String, url: String },
}

/// Plans how Chrome's pre-sleep `(session_key, url)` snapshot should be restored on wake-up.
/// Only reuses the attached initial blank tab when it belongs to the exact same session as the
/// first snapshot entry, preventing cross-session tab leakage on wake.
fn plan_sleep_restore(
    initial_tab: Option<(&str, &str)>,
    snapshot: Vec<(String, String)>,
) -> Vec<SleepRestoreAction> {
    let mut actions = Vec::new();
    let mut iter = snapshot.into_iter().take(MAX_BROWSER_TABS);
    if let Some((first_sk, first_url)) = iter.next() {
        let norm_first = normalize_session_key(Some(&first_sk));
        if let Some((init_tab_id, init_sk)) = initial_tab
            && normalize_session_key(Some(init_sk)) == norm_first
        {
            actions.push(SleepRestoreAction::NavigateInitial {
                tab_id: init_tab_id.to_owned(),
                url: first_url,
            });
        } else {
            actions.push(SleepRestoreAction::CreateInSession {
                session_key: norm_first,
                url: first_url,
            });
        }
    }
    for (sk, url) in iter {
        actions.push(SleepRestoreAction::CreateInSession {
            session_key: normalize_session_key(Some(&sk)),
            url,
        });
    }
    actions
}

fn handle_cdp_state_event(
    shared: &Arc<SharedBrowserState>,
    session_id: Option<&str>,
    method: &str,
    params: &Value,
) {
    // Popup auto-adoption via Target.attachedToTarget (flatten: true).
    if method == "Target.attachedToTarget" {
        let Some(target_info) = params.get("targetInfo") else {
            return;
        };
        if target_info.get("type").and_then(Value::as_str) != Some("page") {
            return;
        }
        let Some(new_sid) = params.get("sessionId").and_then(Value::as_str) else {
            return;
        };
        let Some(target_id) = target_info.get("targetId").and_then(Value::as_str) else {
            return;
        };
        let already_known = shared
            .target_to_tab
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .contains_key(target_id);
        if already_known {
            return;
        }
        let current_len = shared
            .tabs
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .len();
        if current_len >= MAX_BROWSER_TABS {
            return;
        }
        let tab_id = format!("tab-{}", Uuid::new_v4().simple());
        let vp = ViewportSpec::default();
        let inherited_session = target_info
            .get("openerId")
            .and_then(Value::as_str)
            .and_then(|opener_target| {
                shared
                    .target_to_tab
                    .read()
                    .unwrap_or_else(|e| e.into_inner())
                    .get(opener_target)
                    .cloned()
            })
            .and_then(|opener_tab_id| {
                shared
                    .tabs
                    .read()
                    .unwrap_or_else(|e| e.into_inner())
                    .get(&opener_tab_id)
                    .map(|r| r.session_key.clone())
            })
            .unwrap_or_else(|| {
                shared
                    .active_session_key
                    .read()
                    .unwrap_or_else(|e| e.into_inner())
                    .clone()
            });
        let used_ms = shared.next_activity_ms();
        let info = BrowserTabInfo {
            tab_id: tab_id.clone(),
            target_id: target_id.to_owned(),
            url: target_info
                .get("url")
                .and_then(Value::as_str)
                .unwrap_or("about:blank")
                .to_owned(),
            title: target_info
                .get("title")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_owned(),
            loading: true,
            can_go_back: false,
            can_go_forward: false,
            viewport_width: vp.width,
            viewport_height: vp.height,
            dpr_x100: vp.dpr_x100,
            mobile: vp.mobile,
            session_key: Some(inherited_session.clone()),
        };
        {
            let mut order = shared.tab_order.write().unwrap_or_else(|e| e.into_inner());
            let mut tabs = shared.tabs.write().unwrap_or_else(|e| e.into_inner());
            let cur_session = shared
                .active_session_key
                .read()
                .unwrap_or_else(|e| e.into_inner());
            let mut sess_map = shared
                .session_active_tabs
                .write()
                .unwrap_or_else(|e| e.into_inner());
            let mut active = shared
                .active_tab_id
                .write()
                .unwrap_or_else(|e| e.into_inner());
            tabs.insert(
                tab_id.clone(),
                TabRecord {
                    info: info.clone(),
                    session_id: new_sid.to_owned(),
                    session_key: inherited_session.clone(),
                    last_used_ms: used_ms,
                    console_logs: VecDeque::with_capacity(64),
                    network_entries: VecDeque::with_capacity(64),
                    network_index: HashMap::new(),
                    next_console_seq: 0,
                    next_network_seq: 0,
                    screencast_active: false,
                    picker_nonce: None,
                },
            );
            order.push(tab_id.clone());
            sess_map.insert(inherited_session.clone(), tab_id.clone());
            if *cur_session == inherited_session {
                *active = Some(tab_id.clone());
            }
        }
        shared
            .session_to_tab
            .write()
            .unwrap_or_else(|e| e.into_inner())
            .insert(new_sid.to_owned(), tab_id.clone());
        shared
            .target_to_tab
            .write()
            .unwrap_or_else(|e| e.into_inner())
            .insert(target_id.to_owned(), tab_id);
        let _ = shared
            .devtools_tx
            .send(DevtoolsEvent::TabUpdated { tab: info });
        return;
    }

    if method == "Target.targetInfoChanged" {
        if let Some(tinfo) = params.get("targetInfo")
            && let Some(target_id) = tinfo.get("targetId").and_then(Value::as_str)
            && let Some(tab_id) = shared
                .target_to_tab
                .read()
                .unwrap_or_else(|e| e.into_inner())
                .get(target_id)
                .cloned()
        {
            let updated = {
                let mut tabs = shared.tabs.write().unwrap_or_else(|e| e.into_inner());
                tabs.get_mut(&tab_id).map(|rec| {
                    if let Some(u) = tinfo.get("url").and_then(Value::as_str) {
                        rec.info.url = u.to_owned();
                    }
                    if let Some(t) = tinfo.get("title").and_then(Value::as_str) {
                        rec.info.title = t.to_owned();
                    }
                    rec.info.clone()
                })
            };
            if let Some(tab) = updated {
                let _ = shared.devtools_tx.send(DevtoolsEvent::TabUpdated { tab });
            }
        }
        return;
    }

    let Some(sid) = session_id else {
        return;
    };
    let Some(tab_id) = shared
        .session_to_tab
        .read()
        .unwrap_or_else(|e| e.into_inner())
        .get(sid)
        .cloned()
    else {
        return;
    };

    match method {
        "Page.frameStartedLoading" => {
            if let Some(tab) = update_tab_info(shared, &tab_id, |i| i.loading = true) {
                let _ = shared.devtools_tx.send(DevtoolsEvent::TabUpdated { tab });
            }
        }
        "Page.frameStoppedLoading" | "Page.loadEventFired" => {
            if let Some(tab) = update_tab_info(shared, &tab_id, |i| i.loading = false) {
                let _ = shared.devtools_tx.send(DevtoolsEvent::TabUpdated { tab });
            }
        }
        "Page.frameNavigated" => {
            // Only track top-level frame navigation (parentId is absent).
            if params.pointer("/frame/parentId").is_none() {
                let cleared_picker = {
                    let mut tabs = shared.tabs.write().unwrap_or_else(|e| e.into_inner());
                    tabs.get_mut(&tab_id)
                        .and_then(|rec| rec.picker_nonce.take())
                        .is_some()
                };
                if cleared_picker {
                    let _ = shared.devtools_tx.send(DevtoolsEvent::PickerStateChanged {
                        tab_id: tab_id.clone(),
                        active: false,
                    });
                }
                if let Some(url) = params.pointer("/frame/url").and_then(Value::as_str)
                    && let Some(tab) = update_tab_info(shared, &tab_id, |i| i.url = url.to_owned())
                {
                    let _ = shared.devtools_tx.send(DevtoolsEvent::TabUpdated { tab });
                }
            }
        }
        "Page.navigatedWithinDocument" => {
            if let Some(url) = params.get("url").and_then(Value::as_str)
                && let Some(tab) = update_tab_info(shared, &tab_id, |i| i.url = url.to_owned())
            {
                let _ = shared.devtools_tx.send(DevtoolsEvent::TabUpdated { tab });
            }
        }
        "Runtime.consoleAPICalled" => {
            let level = params
                .get("type")
                .and_then(Value::as_str)
                .unwrap_or("log")
                .to_owned();
            let text = params
                .get("args")
                .and_then(Value::as_array)
                .map(|arr| {
                    arr.iter()
                        .map(format_remote_object)
                        .collect::<Vec<_>>()
                        .join(" ")
                })
                .unwrap_or_default();
            let expected_nonce = shared
                .tabs
                .read()
                .unwrap_or_else(|e| e.into_inner())
                .get(&tab_id)
                .and_then(|rec| rec.picker_nonce.clone());
            if let Some(maybe_picker_ev) =
                parse_picker_console_message(&text, expected_nonce.as_deref())
            {
                if let Some(ev) = maybe_picker_ev {
                    match ev {
                        PickerScriptEvent::ElementPicked(element) => {
                            if let Some(rec) = shared
                                .tabs
                                .write()
                                .unwrap_or_else(|e| e.into_inner())
                                .get_mut(&tab_id)
                            {
                                rec.picker_nonce = None;
                            }
                            let _ = shared.devtools_tx.send(DevtoolsEvent::ElementPicked {
                                tab_id: tab_id.clone(),
                                element,
                            });
                            let _ = shared.devtools_tx.send(DevtoolsEvent::PickerStateChanged {
                                tab_id: tab_id.clone(),
                                active: false,
                            });
                        }
                        PickerScriptEvent::PickerStateChanged(active) => {
                            if !active
                                && let Some(rec) = shared
                                    .tabs
                                    .write()
                                    .unwrap_or_else(|e| e.into_inner())
                                    .get_mut(&tab_id)
                            {
                                rec.picker_nonce = None;
                            }
                            let _ = shared.devtools_tx.send(DevtoolsEvent::PickerStateChanged {
                                tab_id: tab_id.clone(),
                                active,
                            });
                        }
                    }
                }
                return;
            }
            let stack_frames = extract_stack_frames(params.get("stackTrace"));
            let (source_url, line_number) = extract_top_location(params.get("stackTrace"));
            let entry = ConsoleEntry {
                seq: 0,
                tab_id: tab_id.clone(),
                level,
                text,
                source_url,
                line_number,
                stack_frames,
                timestamp_ms: now_epoch_ms(),
            };
            push_console_to_tab(shared, &tab_id, entry);
        }
        "Runtime.exceptionThrown" => {
            let details = params.get("exceptionDetails").unwrap_or(&Value::Null);
            let text = details
                .pointer("/exception/description")
                .and_then(Value::as_str)
                .or_else(|| details.get("text").and_then(Value::as_str))
                .unwrap_or("Uncaught exception")
                .to_owned();
            let source_url = details.get("url").and_then(Value::as_str).map(str::to_owned);
            let line_number = details
                .get("lineNumber")
                .and_then(Value::as_u64)
                .map(|n| n as u32);
            let stack_frames = extract_stack_frames(details.get("stackTrace"));
            let entry = ConsoleEntry {
                seq: 0,
                tab_id: tab_id.clone(),
                level: "error".to_owned(),
                text,
                source_url,
                line_number,
                stack_frames,
                timestamp_ms: now_epoch_ms(),
            };
            push_console_to_tab(shared, &tab_id, entry);
        }
        "Log.entryAdded" => {
            if let Some(raw) = params.get("entry") {
                let entry = ConsoleEntry {
                    seq: 0,
                    tab_id: tab_id.clone(),
                    level: raw
                        .get("level")
                        .and_then(Value::as_str)
                        .unwrap_or("info")
                        .to_owned(),
                    text: raw
                        .get("text")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_owned(),
                    source_url: raw.get("url").and_then(Value::as_str).map(str::to_owned),
                    line_number: raw
                        .get("lineNumber")
                        .and_then(Value::as_u64)
                        .map(|n| n as u32),
                    stack_frames: extract_stack_frames(raw.get("stackTrace")),
                    timestamp_ms: now_epoch_ms(),
                };
                push_console_to_tab(shared, &tab_id, entry);
            }
        }
        "Network.requestWillBeSent" => {
            let Some(request_id) = params.get("requestId").and_then(Value::as_str) else {
                return;
            };
            let req = params.get("request").unwrap_or(&Value::Null);
            let url = req
                .get("url")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_owned();
            let method = req
                .get("method")
                .and_then(Value::as_str)
                .unwrap_or("GET")
                .to_owned();
            let resource_type = params
                .get("type")
                .and_then(Value::as_str)
                .map(str::to_owned);
            let request_headers = extract_headers_map(req.get("headers"));
            let entry = NetworkEntry {
                seq: 0,
                tab_id: tab_id.clone(),
                request_id: request_id.to_owned(),
                url,
                method,
                resource_type,
                status: None,
                status_text: None,
                mime_type: None,
                request_headers,
                response_headers: HashMap::new(),
                started_at_ms: now_epoch_ms(),
                duration_ms: None,
                encoded_data_length: 0,
                failed_error: None,
            };
            let emitted = {
                let mut tabs = shared.tabs.write().unwrap_or_else(|e| e.into_inner());
                tabs.get_mut(&tab_id).map(|rec| rec.upsert_network_start(entry))
            };
            if let Some(e) = emitted {
                let _ = shared.devtools_tx.send(DevtoolsEvent::Network { entry: e });
            }
        }
        "Network.responseReceived" => {
            let Some(request_id) = params.get("requestId").and_then(Value::as_str) else {
                return;
            };
            let resp = params.get("response").unwrap_or(&Value::Null);
            let status = resp
                .get("status")
                .and_then(Value::as_u64)
                .map(|n| n.min(u16::MAX as u64) as u16);
            let status_text = resp
                .get("statusText")
                .and_then(Value::as_str)
                .map(str::to_owned);
            let mime_type = resp
                .get("mimeType")
                .and_then(Value::as_str)
                .map(str::to_owned);
            let response_headers = extract_headers_map(resp.get("headers"));

            let emitted = {
                let mut tabs = shared.tabs.write().unwrap_or_else(|e| e.into_inner());
                tabs.get_mut(&tab_id).and_then(|rec| {
                    rec.update_network(request_id, |entry| {
                        entry.status = status;
                        entry.status_text = status_text;
                        entry.mime_type = mime_type;
                        entry.response_headers = response_headers;
                    })
                })
            };
            if let Some(e) = emitted {
                let _ = shared.devtools_tx.send(DevtoolsEvent::Network { entry: e });
            }
        }
        "Network.loadingFinished" => {
            let Some(request_id) = params.get("requestId").and_then(Value::as_str) else {
                return;
            };
            let encoded = params
                .get("encodedDataLength")
                .and_then(Value::as_f64)
                .unwrap_or(0.0)
                .max(0.0) as u64;
            let now = now_epoch_ms();
            let emitted = {
                let mut tabs = shared.tabs.write().unwrap_or_else(|e| e.into_inner());
                tabs.get_mut(&tab_id).and_then(|rec| {
                    rec.update_network(request_id, |entry| {
                        entry.encoded_data_length = encoded;
                        entry.duration_ms = Some(now.saturating_sub(entry.started_at_ms));
                    })
                })
            };
            if let Some(e) = emitted {
                let _ = shared.devtools_tx.send(DevtoolsEvent::Network { entry: e });
            }
        }
        "Network.loadingFailed" => {
            let Some(request_id) = params.get("requestId").and_then(Value::as_str) else {
                return;
            };
            let err_text = params
                .get("errorText")
                .and_then(Value::as_str)
                .unwrap_or("Network error")
                .to_owned();
            let now = now_epoch_ms();
            let emitted = {
                let mut tabs = shared.tabs.write().unwrap_or_else(|e| e.into_inner());
                tabs.get_mut(&tab_id).and_then(|rec| {
                    rec.update_network(request_id, |entry| {
                        entry.failed_error = Some(err_text);
                        entry.duration_ms = Some(now.saturating_sub(entry.started_at_ms));
                    })
                })
            };
            if let Some(e) = emitted {
                let _ = shared.devtools_tx.send(DevtoolsEvent::Network { entry: e });
            }
        }
        _ => {}
    }
}

fn update_tab_info(
    shared: &Arc<SharedBrowserState>,
    tab_id: &str,
    f: impl FnOnce(&mut BrowserTabInfo),
) -> Option<BrowserTabInfo> {
    let mut tabs = shared.tabs.write().unwrap_or_else(|e| e.into_inner());
    let rec = tabs.get_mut(tab_id)?;
    f(&mut rec.info);
    Some(rec.info.clone())
}

fn push_console_to_tab(shared: &Arc<SharedBrowserState>, tab_id: &str, entry: ConsoleEntry) {
    let emitted = {
        let mut tabs = shared.tabs.write().unwrap_or_else(|e| e.into_inner());
        tabs.get_mut(tab_id).map(|rec| rec.push_console(entry))
    };
    if let Some(e) = emitted {
        let _ = shared.devtools_tx.send(DevtoolsEvent::Console { entry: e });
    }
}

fn format_remote_object(val: &Value) -> String {
    if let Some(s) = val.get("value").and_then(Value::as_str) {
        return s.to_owned();
    }
    if let Some(v) = val.get("value")
        && !v.is_null()
    {
        return v.to_string();
    }
    if let Some(desc) = val.get("description").and_then(Value::as_str) {
        return desc.to_owned();
    }
    val.get("type")
        .and_then(Value::as_str)
        .unwrap_or("undefined")
        .to_owned()
}

fn extract_stack_frames(stack_trace: Option<&Value>) -> Vec<String> {
    let Some(frames) = stack_trace
        .and_then(|st| st.get("callFrames"))
        .and_then(Value::as_array)
    else {
        return Vec::new();
    };
    frames
        .iter()
        .take(5)
        .map(|f| {
            let fn_name = f
                .get("functionName")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .unwrap_or("(anonymous)");
            let url = f.get("url").and_then(Value::as_str).unwrap_or("");
            let line = f.get("lineNumber").and_then(Value::as_u64).unwrap_or(0) + 1;
            let col = f.get("columnNumber").and_then(Value::as_u64).unwrap_or(0) + 1;
            format!("at {fn_name} ({url}:{line}:{col})")
        })
        .collect()
}

fn extract_top_location(stack_trace: Option<&Value>) -> (Option<String>, Option<u32>) {
    let Some(first) = stack_trace
        .and_then(|st| st.get("callFrames"))
        .and_then(Value::as_array)
        .and_then(|arr| arr.first())
    else {
        return (None, None);
    };
    let url = first
        .get("url")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(str::to_owned);
    let line = first
        .get("lineNumber")
        .and_then(Value::as_u64)
        .map(|n| (n + 1) as u32);
    (url, line)
}

fn extract_headers_map(val: Option<&Value>) -> HashMap<String, String> {
    let Some(obj) = val.and_then(Value::as_object) else {
        return HashMap::new();
    };
    obj.iter()
        .filter_map(|(k, v)| {
            let s = v
                .as_str()
                .map(str::to_owned)
                .or_else(|| v.as_i64().map(|n| n.to_string()))?;
            Some((k.clone(), s))
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn launch_args_enforce_security_and_platform_specific_flags() {
        let profile = Path::new("/tmp/test-profile");
        let mac_args = build_chrome_launch_args(profile, true, "macos");
        assert!(mac_args.contains(&"--headless=new".to_owned()));
        assert!(mac_args.contains(&"--remote-debugging-pipe".to_owned()));
        assert!(mac_args.contains(&"--disable-blink-features=AutomationControlled".to_owned()));
        assert!(mac_args.contains(&"--use-mock-keychain".to_owned()));
        assert!(!mac_args.iter().any(|a| a.contains("--no-sandbox")));
        assert!(!mac_args.iter().any(|a| a.contains("--remote-allow-origins")));

        let linux_args = build_chrome_launch_args(profile, true, "linux");
        assert!(linux_args.contains(&"--password-store=basic".to_owned()));
        assert!(!linux_args.iter().any(|a| a.contains("--no-sandbox")));

        let win_args = build_chrome_launch_args(profile, false, "windows");
        assert!(win_args.contains(&"--remote-debugging-port=0".to_owned()));
        assert!(win_args.contains(&"--remote-debugging-address=127.0.0.1".to_owned()));
        assert!(!win_args.iter().any(|a| a.contains("--remote-allow-origins")));
    }

    #[test]
    fn normalizes_headless_user_agent_and_keeps_client_hints_coherent() {
        let raw = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/159.0.8154.112 Safari/537.36";
        let clean = normalize_headless_user_agent(raw);
        assert!(!clean.contains("HeadlessChrome"));
        assert!(clean.contains("Chrome/159.0.8154.112"));

        let ov = build_user_agent_override(raw, "HeadlessChrome/159.0.8154.112", false);
        assert_eq!(ov["userAgent"].as_str().unwrap(), clean);
        assert_eq!(
            ov["userAgentMetadata"]["fullVersion"].as_str().unwrap(),
            "159.0.8154.112"
        );
        assert_eq!(ov["userAgentMetadata"]["brands"][1]["version"], "159");
    }

    #[test]
    fn extracts_devtools_loopback_ws_url_and_rejects_non_loopback() {
        let line = "DevTools listening on ws://127.0.0.1:51923/devtools/browser/abc-123";
        let (url, port) = extract_devtools_ws_url(line).unwrap();
        assert_eq!(url, "ws://127.0.0.1:51923/devtools/browser/abc-123");
        assert_eq!(port, 51923);

        assert!(
            extract_devtools_ws_url(
                "DevTools listening on ws://0.0.0.0:9222/devtools/browser/abc"
            )
            .is_none()
        );
        assert!(
            extract_devtools_ws_url(
                "DevTools listening on ws://192.168.1.10:9222/devtools/browser/abc"
            )
            .is_none()
        );
    }

    #[test]
    fn parses_singleton_lock_and_heals_dead_pid_symlink() {
        assert_eq!(parse_singleton_lock_pid("my-macbook.local-999999"), Some(999999));
        assert_eq!(parse_singleton_lock_pid("invalid"), None);

        #[cfg(unix)]
        {
            let dir = std::env::temp_dir().join(format!("anticode-prof-lock-{}", Uuid::new_v4()));
            std::fs::create_dir_all(&dir).unwrap();
            let lock = dir.join("SingletonLock");
            let sock = dir.join("SingletonSocket");
            // PID 99999999 is guaranteed non-existent on macOS/Linux.
            std::os::unix::fs::symlink("test-host-99999999", &lock).unwrap();
            std::fs::write(&sock, b"").unwrap();

            assert!(heal_stale_profile_locks(&dir));
            assert!(lock.symlink_metadata().is_err());
            assert!(!sock.exists());

            let _ = std::fs::remove_dir_all(&dir);
        }
    }

    #[tokio::test]
    async fn clear_profile_cache_preserves_cookies_and_clear_all_resets_profile() {
        let dir = std::env::temp_dir().join(format!("anticode-prof-clear-{}", Uuid::new_v4()));
        let cache_dir = dir.join("Default").join("Cache");
        let cookies_file = dir.join("Default").join("Cookies");
        std::fs::create_dir_all(&cache_dir).unwrap();
        std::fs::write(cache_dir.join("blob.bin"), vec![1u8; 4096]).unwrap();
        std::fs::write(&cookies_file, b"sqlite-cookies-keep-me").unwrap();

        let mgr = ChromeProcessManager::new(dir.clone());
        let res_cache = mgr.clear_profile(ProfileClearMode::Cache).await.unwrap();
        assert!(res_cache.cleared_bytes >= 4096);
        assert!(!cache_dir.exists());
        assert!(cookies_file.is_file());

        let res_all = mgr.clear_profile(ProfileClearMode::All).await.unwrap();
        assert_eq!(res_all.mode, ProfileClearMode::All);
        assert!(!cookies_file.exists());
        assert!(dir.is_dir());

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn tab_ring_buffers_respect_500_console_and_300_network_caps() {
        let mut rec = TabRecord {
            info: BrowserTabInfo {
                tab_id: "t1".into(),
                target_id: "tgt1".into(),
                url: "http://localhost:3000".into(),
                title: "Test".into(),
                loading: false,
                can_go_back: false,
                can_go_forward: false,
                viewport_width: 1280,
                viewport_height: 800,
                dpr_x100: 100,
                mobile: false,
                session_key: Some("default".into()),
            },
            session_id: "s1".into(),
            session_key: "default".into(),
            last_used_ms: 1,
            console_logs: VecDeque::new(),
            network_entries: VecDeque::new(),
            network_index: HashMap::new(),
            next_console_seq: 0,
            next_network_seq: 0,
            screencast_active: false,
            picker_nonce: None,
        };

        for i in 0..600 {
            rec.push_console(ConsoleEntry {
                seq: 0,
                tab_id: "t1".into(),
                level: "log".into(),
                text: format!("msg {i}"),
                source_url: None,
                line_number: None,
                stack_frames: Vec::new(),
                timestamp_ms: i,
            });
        }
        assert_eq!(rec.console_logs.len(), CONSOLE_BUFFER_CAP);
        assert_eq!(rec.console_logs.front().unwrap().seq, 101);
        assert_eq!(rec.console_logs.back().unwrap().seq, 600);

        for i in 0..400 {
            rec.upsert_network_start(NetworkEntry {
                seq: 0,
                tab_id: "t1".into(),
                request_id: format!("req-{i}"),
                url: format!("http://localhost:3000/api/{i}"),
                method: "GET".into(),
                resource_type: Some("Fetch".into()),
                status: None,
                status_text: None,
                mime_type: None,
                request_headers: HashMap::new(),
                response_headers: HashMap::new(),
                started_at_ms: i,
                duration_ms: None,
                encoded_data_length: 0,
                failed_error: None,
            });
        }
        assert_eq!(rec.network_entries.len(), NETWORK_BUFFER_CAP);
        assert!(rec.update_network("req-399", |e| e.status = Some(200)).is_some());
        assert_eq!(rec.network_entries.back().unwrap().status, Some(200));
        assert!(rec.update_network("req-0", |e| e.status = Some(200)).is_none());
    }

    #[tokio::test]
    async fn fetch_interceptor_blocks_302_metadata_control_ports_and_html_data_uris() {
        use crate::browser::security::BlockedLocalPorts;
        use std::net::{IpAddr, Ipv4Addr};
        use std::pin::Pin;

        struct MockDns(HashMap<String, Vec<IpAddr>>);
        impl HostDnsResolver for MockDns {
            fn resolve(
                &self,
                host: String,
                _port: u16,
            ) -> Pin<Box<dyn std::future::Future<Output = std::io::Result<Vec<IpAddr>>> + Send>>
            {
                let res = self.0.get(&host).cloned();
                Box::pin(async move {
                    res.ok_or_else(|| {
                        std::io::Error::new(std::io::ErrorKind::NotFound, "NXDOMAIN")
                    })
                })
            }
        }

        let ports = BlockedLocalPorts::new();
        ports.block_port(52222); // simulated MCP/LS port
        let guard = BrowserSecurityGuard::new(ports);
        let dns = MockDns(HashMap::from([
            (
                "example.com".to_owned(),
                vec![IpAddr::V4(Ipv4Addr::new(93, 184, 216, 34))],
            ),
            (
                "rebind.evil".to_owned(),
                vec![IpAddr::V4(Ipv4Addr::new(169, 254, 169, 254))],
            ),
        ]));

        // 302 redirect to cloud metadata & host control-plane ports (47600, 52222) -> Block
        assert!(matches!(
            decide_fetch_request_action(
                &guard,
                &dns,
                "http://169.254.169.254/latest/meta-data/",
                Some("Document")
            )
            .await,
            FetchInterceptDecision::Block(_)
        ));
        assert!(matches!(
            decide_fetch_request_action(&guard, &dns, "http://127.0.0.1:47600/", Some("XHR")).await,
            FetchInterceptDecision::Block(_)
        ));
        assert!(matches!(
            decide_fetch_request_action(&guard, &dns, "http://127.0.0.1:52222/mcp", Some("Fetch"))
                .await,
            FetchInterceptDecision::Block(_)
        ));
        assert!(matches!(
            decide_fetch_request_action(&guard, &dns, "https://rebind.evil/hook", Some("Document"))
                .await,
            FetchInterceptDecision::Block(_)
        ));
        assert!(matches!(
            decide_fetch_request_action(&guard, &dns, "file:///etc/passwd", Some("Document")).await,
            FetchInterceptDecision::Block(_)
        ));
        assert!(matches!(
            decide_fetch_request_action(
                &guard,
                &dns,
                "data:text/html,<script>alert(1)</script>",
                Some("Document")
            )
            .await,
            FetchInterceptDecision::Block(_)
        ));
        assert!(matches!(
            decide_fetch_request_action(
                &guard,
                &dns,
                "data:image/svg+xml,<svg onload=alert(1)>",
                Some("Image")
            )
            .await,
            FetchInterceptDecision::Block(_)
        ));

        // Permitted targets: public HTTPS, non-blacklisted dev localhost, static data:image/png, about:blank
        assert_eq!(
            decide_fetch_request_action(&guard, &dns, "https://example.com/app", Some("Document"))
                .await,
            FetchInterceptDecision::Allow
        );
        assert_eq!(
            decide_fetch_request_action(&guard, &dns, "http://127.0.0.1:5173/", Some("Document"))
                .await,
            FetchInterceptDecision::Allow
        );
        assert_eq!(
            decide_fetch_request_action(
                &guard,
                &dns,
                "data:image/png;base64,iVBORw0KGgo=",
                Some("Image")
            )
            .await,
            FetchInterceptDecision::Allow
        );
        assert_eq!(
            decide_fetch_request_action(&guard, &dns, "about:blank", Some("Document")).await,
            FetchInterceptDecision::Allow
        );
    }

    pub(super) fn insert_mock_chrome_tab(
        mgr: &ChromeProcessManager,
        tab_id: &str,
        session_key: &str,
        last_used_ms: u64,
    ) {
        let sk = normalize_session_key(Some(session_key));
        let info = BrowserTabInfo {
            tab_id: tab_id.to_owned(),
            target_id: format!("tgt-{tab_id}"),
            url: format!("https://example.com/{tab_id}"),
            title: tab_id.to_owned(),
            loading: false,
            can_go_back: false,
            can_go_forward: false,
            viewport_width: 1280,
            viewport_height: 800,
            dpr_x100: 100,
            mobile: false,
            session_key: Some(sk.clone()),
        };
        let mut order = mgr
            .shared
            .tab_order
            .write()
            .unwrap_or_else(|e| e.into_inner());
        let mut tabs = mgr.shared.tabs.write().unwrap_or_else(|e| e.into_inner());
        let cur = mgr
            .shared
            .active_session_key
            .read()
            .unwrap_or_else(|e| e.into_inner());
        let mut sess_map = mgr
            .shared
            .session_active_tabs
            .write()
            .unwrap_or_else(|e| e.into_inner());
        let mut active = mgr
            .shared
            .active_tab_id
            .write()
            .unwrap_or_else(|e| e.into_inner());
        tabs.insert(
            tab_id.to_owned(),
            TabRecord {
                info,
                session_id: format!("sid-{tab_id}"),
                session_key: sk.clone(),
                last_used_ms,
                console_logs: VecDeque::new(),
                network_entries: VecDeque::new(),
                network_index: HashMap::new(),
                next_console_seq: 0,
                next_network_seq: 0,
                screencast_active: false,
                picker_nonce: None,
            },
        );
        order.push(tab_id.to_owned());
        sess_map.insert(sk.clone(), tab_id.to_owned());
        if *cur == sk {
            *active = Some(tab_id.to_owned());
        }
    }

    #[test]
    fn chrome_session_isolation_switch_migrate_close_and_lru() {
        let dir = std::env::temp_dir().join(format!("anticode-chrome-sess-{}", Uuid::new_v4()));
        let mgr = ChromeProcessManager::new(dir);

        // Normalize blank keys to "default"
        assert_eq!(normalize_session_key(None), "default");
        assert_eq!(normalize_session_key(Some("   ")), "default");
        assert_eq!(normalize_session_key(Some(" sess-a ")), "sess-a");

        // Create tabs in sess-a and sess-b
        mgr.set_active_session("sess-a");
        insert_mock_chrome_tab(&mgr, "tab-a1", "sess-a", 10);
        insert_mock_chrome_tab(&mgr, "tab-a2", "sess-a", 20);
        assert_eq!(mgr.list_tabs().len(), 2);
        assert_eq!(mgr.active_tab_id().as_deref(), Some("tab-a2"));

        // Switch to empty sess-b -> active_tab_id becomes None
        let (b_tabs, b_active) = mgr.set_active_session("sess-b");
        assert!(b_tabs.is_empty());
        assert_eq!(b_active, None);
        assert_eq!(mgr.active_tab_id(), None);

        // Switch back to sess-a -> restores remembered tab-a2
        let (a_tabs, a_active) = mgr.set_active_session("sess-a");
        assert_eq!(a_tabs.len(), 2);
        assert_eq!(a_active.as_deref(), Some("tab-a2"));

        // Migrate temp draft session to real cascadeId
        mgr.set_active_session("temp:draft-1");
        insert_mock_chrome_tab(&mgr, "tab-tmp", "temp:draft-1", 30);
        let (migrated_tabs, migrated_active) =
            mgr.migrate_session("temp:draft-1", "local::/proj::cascade-99");
        assert_eq!(migrated_tabs.len(), 1);
        assert_eq!(migrated_tabs[0].tab_id, "tab-tmp");
        assert_eq!(
            migrated_tabs[0].session_key.as_deref(),
            Some("local::/proj::cascade-99")
        );
        assert_eq!(migrated_active.as_deref(), Some("tab-tmp"));
        assert_eq!(mgr.active_session_key(), "local::/proj::cascade-99");
        assert!(mgr.list_tabs_for_session(Some("temp:draft-1")).is_empty());

        // Closing the last tab in current session must set active_tab_id to None (never jump to sess-a)
        let removed = mgr.remove_tab_state("tab-tmp");
        assert!(removed.is_some());
        assert_eq!(mgr.active_tab_id(), None);
        assert!(mgr.list_tabs().is_empty());
        assert_eq!(mgr.list_tabs_for_session(Some("sess-a")).len(), 2);

        // Cross-session LRU victim picks oldest tab outside target session when at MAX_BROWSER_TABS
        for i in 0..6 {
            insert_mock_chrome_tab(&mgr, &format!("tab-c{i}"), "sess-c", 100 + i as u64);
        }
        assert_eq!(mgr.list_all_tabs().len(), MAX_BROWSER_TABS);
        // tab-a1 has last_used_ms=10, oldest outside sess-c
        assert_eq!(
            mgr.select_cross_session_lru_victim("sess-c").as_deref(),
            Some("tab-a1")
        );
    }

    #[test]
    fn chrome_sleep_snapshot_and_restore_preserves_session_isolation() {
        let dir = std::env::temp_dir().join(format!("anticode-chrome-sleep-{}", Uuid::new_v4()));
        let mgr = ChromeProcessManager::new(dir);

        mgr.set_active_session("sess-a");
        insert_mock_chrome_tab(&mgr, "tab-a1", "sess-a", 10);
        mgr.set_active_session("temp:draft");
        insert_mock_chrome_tab(&mgr, "tab-d1", "temp:draft", 20);

        let snap = mgr.collect_sleep_snapshot();
        assert_eq!(
            snap,
            vec![
                ("sess-a".to_owned(), "https://example.com/tab-a1".to_owned()),
                (
                    "temp:draft".to_owned(),
                    "https://example.com/tab-d1".to_owned()
                ),
            ]
        );

        // Migrating a session while asleep also migrates pending sleep snapshot entries.
        *mgr.shared.sleep_snapshot_urls.lock().unwrap() = snap.clone();
        mgr.migrate_session("temp:draft", "cascade-real");
        let migrated_snap = mgr.shared.sleep_snapshot_urls.lock().unwrap().clone();
        assert_eq!(
            migrated_snap,
            vec![
                ("sess-a".to_owned(), "https://example.com/tab-a1".to_owned()),
                (
                    "cascade-real".to_owned(),
                    "https://example.com/tab-d1".to_owned()
                ),
            ]
        );

        // Waking while active in empty sess-b must NOT reuse sess-b's initial tab for sess-a's URL.
        let cross_plan = plan_sleep_restore(Some(("tab-init-b", "sess-b")), migrated_snap.clone());
        assert_eq!(
            cross_plan,
            vec![
                SleepRestoreAction::CreateInSession {
                    session_key: "sess-a".to_owned(),
                    url: "https://example.com/tab-a1".to_owned(),
                },
                SleepRestoreAction::CreateInSession {
                    session_key: "cascade-real".to_owned(),
                    url: "https://example.com/tab-d1".to_owned(),
                },
            ]
        );

        // Waking in sess-a reuses the same-session initial tab for the first entry only.
        let same_plan = plan_sleep_restore(Some(("tab-init-a", "sess-a")), migrated_snap);
        assert_eq!(
            same_plan,
            vec![
                SleepRestoreAction::NavigateInitial {
                    tab_id: "tab-init-a".to_owned(),
                    url: "https://example.com/tab-a1".to_owned(),
                },
                SleepRestoreAction::CreateInSession {
                    session_key: "cascade-real".to_owned(),
                    url: "https://example.com/tab-d1".to_owned(),
                },
            ]
        );
    }

    #[test]
    fn chrome_attach_existing_target_reconciles_explicit_session_key() {
        let dir = std::env::temp_dir().join(format!("anticode-chrome-race-{}", Uuid::new_v4()));
        let mgr = ChromeProcessManager::new(dir);

        // User already has a tab in sess-b and is currently viewing sess-b.
        mgr.set_active_session("sess-b");
        insert_mock_chrome_tab(&mgr, "tab-b-orig", "sess-b", 10);
        assert_eq!(mgr.active_tab_id().as_deref(), Some("tab-b-orig"));

        // Simulate Target.attachedToTarget racing ahead of attach_page_target(..., Some("sess-a")):
        // without openerId, it temporarily binds target "tgt-race" to active session "sess-b".
        handle_cdp_state_event(
            &mgr.shared,
            None,
            "Target.attachedToTarget",
            &json!({
                "sessionId": "cdp-sid-race",
                "targetInfo": {
                    "type": "page",
                    "targetId": "tgt-race",
                    "url": "https://a.example",
                    "title": "A"
                }
            }),
        );

        let raced_tab_id = mgr
            .shared
            .target_to_tab
            .read()
            .unwrap()
            .get("tgt-race")
            .cloned()
            .expect("target should be registered");
        assert_eq!(mgr.tab_session_key(&raced_tab_id).as_deref(), Some("sess-b"));
        assert_eq!(mgr.active_tab_id().as_deref(), Some(raced_tab_id.as_str()));

        // attach_page_target's existing-target path reconciles explicit session_key = "sess-a".
        let (reconciled, moved_from) = mgr
            .reassign_tab_session(&raced_tab_id, "sess-a")
            .expect("tab must exist");
        assert_eq!(moved_from.as_deref(), Some("sess-b"));
        assert_eq!(reconciled.session_key.as_deref(), Some("sess-a"));
        assert_eq!(mgr.tab_session_key(&raced_tab_id).as_deref(), Some("sess-a"));
        assert_eq!(
            mgr.active_tab_id_for_session("sess-a").as_deref(),
            Some(raced_tab_id.as_str())
        );

        // sess-b must cleanly restore its original tab and no longer contain the raced tab.
        assert_eq!(mgr.active_tab_id().as_deref(), Some("tab-b-orig"));
        assert_eq!(
            mgr.active_tab_id_for_session("sess-b").as_deref(),
            Some("tab-b-orig")
        );
        let b_tabs = mgr.list_tabs_for_session(Some("sess-b"));
        assert_eq!(b_tabs.len(), 1);
        assert_eq!(b_tabs[0].tab_id, "tab-b-orig");

        // Also verify reconciling when old session was otherwise empty restores active_tab_id = None.
        mgr.set_active_session("sess-empty");
        handle_cdp_state_event(
            &mgr.shared,
            None,
            "Target.attachedToTarget",
            &json!({
                "sessionId": "cdp-sid-race-2",
                "targetInfo": {
                    "type": "page",
                    "targetId": "tgt-race-2",
                    "url": "https://a2.example",
                    "title": "A2"
                }
            }),
        );
        let raced_tab_2 = mgr
            .shared
            .target_to_tab
            .read()
            .unwrap()
            .get("tgt-race-2")
            .cloned()
            .unwrap();
        let (reconciled_2, _) = mgr.reassign_tab_session(&raced_tab_2, "sess-a").unwrap();
        assert_eq!(reconciled_2.session_key.as_deref(), Some("sess-a"));
        assert_eq!(mgr.active_tab_id(), None);
        assert!(mgr.list_tabs_for_session(Some("sess-empty")).is_empty());
    }

    #[test]
    fn cdp_picker_console_messages_dispatch_events_without_polluting_console_logs() {
        let dir = std::env::temp_dir().join(format!("anticode-chrome-picker-{}", Uuid::new_v4()));
        let mgr = ChromeProcessManager::new(dir);
        insert_mock_chrome_tab(&mgr, "tab-p1", "sess-a", 10);
        mgr.shared
            .session_to_tab
            .write()
            .unwrap()
            .insert("sid-tab-p1".into(), "tab-p1".into());
        mgr.shared
            .tabs
            .write()
            .unwrap()
            .get_mut("tab-p1")
            .unwrap()
            .picker_nonce = Some("nonce42".into());

        let mut rx = mgr.subscribe_devtools();

        // 1. Forged picker console message (wrong nonce) must be dropped AND excluded from Console
        let forged = format!(
            "{}badnonce:{}",
            crate::browser::picker_script::PICKER_CONSOLE_PREFIX,
            json!({ "kind": "pickerState", "active": false })
        );
        handle_cdp_state_event(
            &mgr.shared,
            Some("sid-tab-p1"),
            "Runtime.consoleAPICalled",
            &json!({ "type": "debug", "args": [{ "type": "string", "value": forged }] }),
        );
        assert!(rx.try_recv().is_err());
        assert!(mgr.console_entries("tab-p1", None, 0, 50).is_empty());
        assert!(mgr.is_element_picker_active("tab-p1"));

        // 2. Valid elementPicked message emits ElementPicked + PickerStateChanged(false), clears nonce, zero Console pollution
        let picked = format!(
            "{}nonce42:{}",
            crate::browser::picker_script::PICKER_CONSOLE_PREFIX,
            json!({
                "kind": "elementPicked",
                "element": {
                    "selector": "button.cta",
                    "tagName": "button",
                    "id": "",
                    "classes": ["cta"],
                    "text": "Buy now",
                    "htmlSnippet": "<button class=\"cta\">Buy now</button>",
                    "rect": { "x": 1, "y": 2, "width": 80, "height": 30 },
                    "url": "http://localhost:5173/",
                    "title": "App"
                }
            })
        );
        handle_cdp_state_event(
            &mgr.shared,
            Some("sid-tab-p1"),
            "Runtime.consoleAPICalled",
            &json!({ "type": "debug", "args": [{ "type": "string", "value": picked }] }),
        );
        match rx.try_recv().unwrap() {
            DevtoolsEvent::ElementPicked { tab_id, element } => {
                assert_eq!(tab_id, "tab-p1");
                assert_eq!(element["selector"], "button.cta");
                assert_eq!(element["text"], "Buy now");
            }
            other => panic!("expected ElementPicked, got {other:?}"),
        }
        match rx.try_recv().unwrap() {
            DevtoolsEvent::PickerStateChanged { tab_id, active } => {
                assert_eq!(tab_id, "tab-p1");
                assert!(!active);
            }
            other => panic!("expected PickerStateChanged(false), got {other:?}"),
        }
        assert!(!mgr.is_element_picker_active("tab-p1"));
        assert!(mgr.console_entries("tab-p1", None, 0, 50).is_empty());

        // 3. Normal console log still works cleanly
        handle_cdp_state_event(
            &mgr.shared,
            Some("sid-tab-p1"),
            "Runtime.consoleAPICalled",
            &json!({ "type": "log", "args": [{ "type": "string", "value": "normal log" }] }),
        );
        let logs = mgr.console_entries("tab-p1", None, 0, 50);
        assert_eq!(logs.len(), 1);
        assert_eq!(logs[0].text, "normal log");
    }
}
