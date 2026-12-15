use crate::{
    chat,
    ls::{self, LsManager},
    ssh::{self, DataDirMode, ResolvedTarget, TargetTransport, hidden_command},
};
use anyhow::{Context, Result, bail};
use reqwest::{Certificate, Client, Response};
use russh::{ChannelMsg, ChannelWriteHalf, client};
use rustls::{
    DigitallySignedStruct, SignatureScheme,
    client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier},
    pki_types::{CertificateDer, ServerName, UnixTime},
};
use serde::{Deserialize, Serialize};
use serde_json::Value;
#[cfg(windows)]
use std::path::Path;
use std::{
    net::IpAddr,
    process::Stdio,
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
    net::{TcpListener, TcpStream},
    process::{Child, ChildStdin},
    sync::{Mutex as AsyncMutex, OnceCell, oneshot},
    task::JoinHandle,
    time::timeout,
};
use tokio_rustls::TlsConnector;
use url::Url;
use uuid::Uuid;

const SERVICE: &str = "exa.language_server_pb.LanguageServerService";
pub const OFFICIAL_CONFLICT_PREFIX: &str = "OFFICIAL_LS_CONFLICT:";

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OfficialConflict {
    pub host: String,
    pub process: String,
    pub reason: String,
}

pub fn extract_official_conflict_error(err: &anyhow::Error) -> Option<String> {
    let text = format!("{err:#}");
    let idx = text.find(OFFICIAL_CONFLICT_PREFIX)?;
    Some(text[idx..].to_owned())
}

fn official_conflict_error(host: &str, process: &str) -> anyhow::Error {
    let payload = OfficialConflict {
        host: host.to_owned(),
        process: process.to_owned(),
        reason: format!(
            "检测到官方 Antigravity（{process}）正在运行并占用官方数据目录，为防止历史记录与状态库并发写入冲突，已暂停共享模式连接。可关闭官方客户端后重试，或本次临时以隔离目录启动。"
        ),
    };
    let encoded = serde_json::to_string(&payload).unwrap_or_else(|_| "{}".to_owned());
    anyhow::anyhow!("{OFFICIAL_CONFLICT_PREFIX}{encoded}")
}

pub fn is_conflicting_ls_cmdline(cmdline: &str, own_csrf: Option<&str>) -> bool {
    let trimmed = cmdline.trim();
    if trimmed.is_empty() {
        return false;
    }
    if let Some(token) = own_csrf.filter(|t| !t.is_empty())
        && trimmed.contains(token)
    {
        return false;
    }
    let lower = trimmed.to_ascii_lowercase();
    if lower.contains("antigravity-desktop") {
        return false;
    }
    if !lower.contains("language_server") {
        return false;
    }
    lower.contains("app_data_dir=antigravity")
        || lower.contains("app_data_dir antigravity")
        || lower.contains("app_data_dir=\"antigravity\"")
        || lower.contains(".antigravity-server")
        || lower.contains(".antigravity-hub-server")
        || lower.contains(".antigravity-ide-server")
        || lower.contains(r"\antigravity\resources\bin\language_server")
        || lower.contains("/antigravity/resources/bin/language_server")
        || lower.contains("antigravity.app/contents/resources/bin/language_server")
}

async fn detect_official_conflict_local(
    own_csrf: Option<&str>,
    fast_runtime_only: bool,
) -> Option<String> {
    #[cfg(windows)]
    {
        if let Ok(Ok(out)) = timeout(
            Duration::from_secs(2),
            hidden_command("tasklist")
                .args(["/FI", "IMAGENAME eq Antigravity.exe", "/FO", "CSV", "/NH"])
                .kill_on_drop(true)
                .output(),
        )
        .await
        {
            let stdout = String::from_utf8_lossy(&out.stdout);
            if stdout.to_ascii_lowercase().contains("antigravity.exe") {
                return Some("Antigravity.exe".to_owned());
            }
        }

        if fast_runtime_only {
            // Only invoke PowerShell CIM if >1 language_server.exe exists on Windows.
            if let Ok(Ok(out)) = timeout(
                Duration::from_secs(2),
                hidden_command("tasklist")
                    .args([
                        "/FI",
                        "IMAGENAME eq language_server.exe",
                        "/FO",
                        "CSV",
                        "/NH",
                    ])
                    .kill_on_drop(true)
                    .output(),
            )
            .await
            {
                let count = String::from_utf8_lossy(&out.stdout)
                    .lines()
                    .filter(|l| l.to_ascii_lowercase().contains("language_server.exe"))
                    .count();
                if count <= usize::from(own_csrf.is_some()) {
                    return None;
                }
            } else {
                return None;
            }
        }

        if let Ok(Ok(out)) = timeout(
            Duration::from_secs(4),
            hidden_command("powershell.exe")
                .args([
                    "-NoProfile",
                    "-NonInteractive",
                    "-Command",
                    "Get-CimInstance Win32_Process -Filter \"Name LIKE 'language_server%'\" | ForEach-Object { $_.CommandLine }",
                ])
                .kill_on_drop(true)
                .output(),
        )
        .await
        {
            let stdout = String::from_utf8_lossy(&out.stdout);
            for line in stdout.lines() {
                if is_conflicting_ls_cmdline(line, own_csrf) {
                    return Some("language_server.exe".to_owned());
                }
            }
        }
        None
    }

    #[cfg(target_os = "linux")]
    {
        let _ = fast_runtime_only;
        let own_csrf = own_csrf.map(str::to_owned);
        tokio::task::spawn_blocking(move || -> Option<String> {
            let entries = std::fs::read_dir("/proc").ok()?;
            for entry in entries.flatten() {
                let name = entry.file_name();
                let Some(name_str) = name.to_str() else {
                    continue;
                };
                if !name_str.bytes().all(|b| b.is_ascii_digit()) {
                    continue;
                }
                let Ok(bytes) = std::fs::read(entry.path().join("cmdline")) else {
                    continue;
                };
                if bytes.is_empty() {
                    continue;
                }
                let cmdline = bytes
                    .split(|&b| b == 0)
                    .filter(|s| !s.is_empty())
                    .map(|s| String::from_utf8_lossy(s))
                    .collect::<Vec<_>>()
                    .join(" ");
                if is_conflicting_ls_cmdline(&cmdline, own_csrf.as_deref()) {
                    return Some("language_server".to_owned());
                }
            }
            None
        })
        .await
        .ok()
        .flatten()
    }

    #[cfg(target_os = "macos")]
    {
        let _ = fast_runtime_only;
        if let Ok(Ok(out)) = timeout(
            Duration::from_secs(3),
            hidden_command("ps")
                .args(["-eo", "args="])
                .kill_on_drop(true)
                .output(),
        )
        .await
        {
            let stdout = String::from_utf8_lossy(&out.stdout);
            for line in stdout.lines() {
                if is_conflicting_ls_cmdline(line, own_csrf) {
                    return Some("language_server".to_owned());
                }
            }
        }
        None
    }
}

async fn detect_official_conflict_wsl(distro: &str, own_csrf: Option<&str>) -> Option<String> {
    let out = timeout(
        Duration::from_secs(4),
        hidden_command("wsl.exe")
            .args(["-d", distro, "--exec", "sh", "-c", "ps -eo args= 2>/dev/null || true"])
            .kill_on_drop(true)
            .output(),
    )
    .await
    .ok()?
    .ok()?;
    let stdout = String::from_utf8_lossy(&out.stdout);
    for line in stdout.lines() {
        if is_conflicting_ls_cmdline(line, own_csrf) {
            return Some("language_server (WSL)".to_owned());
        }
    }
    None
}

async fn detect_official_conflict_ssh(
    ssh: &client::Handle<ssh::VerifyHost>,
    own_csrf: Option<&str>,
) -> Option<String> {
    let (_, stdout, _) = timeout(
        Duration::from_secs(5),
        ssh::exec_output(ssh, "ps -eo args= 2>/dev/null || true"),
    )
    .await
    .ok()?
    .ok()?;
    for line in stdout.lines() {
        if is_conflicting_ls_cmdline(line, own_csrf) {
            return Some("language_server (SSH)".to_owned());
        }
    }
    None
}

fn parse_pb_conversation_ids(lines: &str, limit: usize) -> Vec<String> {
    let mut ids = Vec::new();
    for raw in lines.lines() {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            continue;
        }
        let file_name = trimmed.rsplit(['/', '\\']).next().unwrap_or(trimmed);
        let Some(stem) = file_name.strip_suffix(".pb") else {
            continue;
        };
        if let Ok(valid) = chat::validate_cascade_id(stem)
            && !ids.iter().any(|existing: &String| existing == valid)
        {
            ids.push(valid.to_owned());
            if ids.len() >= limit {
                break;
            }
        }
    }
    ids
}

pub fn latest_version() -> &'static str {
    ls::latest_verified_version()
}

fn setup_args(
    action: &str,
    version: &str,
    csrf: &str,
    custom_path: &str,
    app_data_dir: &str,
) -> Vec<String> {
    let mut command = vec![
        "sh".to_owned(),
        "-c".to_owned(),
        include_str!("install.sh").to_owned(),
        "antigravity-desktop".to_owned(),
        include_str!("supervise.py").to_owned(),
        csrf.to_owned(),
        action.to_owned(),
        version.to_owned(),
        latest_version().to_owned(),
        custom_path.to_owned(),
        app_data_dir.to_owned(),
    ];
    for &(ver, build, checksum, _) in ls::VERIFIED_RELEASES {
        command.extend([
            ver.to_owned(),
            ls::linux_download_url(ver, build),
            checksum.to_owned(),
        ]);
    }
    command
}

fn setup_command(
    action: &str,
    version: &str,
    csrf: &str,
    custom_path: &str,
    app_data_dir: &str,
) -> String {
    shell_words::join(setup_args(action, version, csrf, custom_path, app_data_dir))
}

#[derive(Default)]
struct LaunchState {
    oauth_url: Option<String>,
    callback_sent: bool,
    error: Option<String>,
    last_stderr: Option<String>,
    closed: bool,
}

impl LaunchState {
    fn waiting_for_callback(&self) -> bool {
        self.oauth_url.is_some() && !self.callback_sent
    }
}

enum RemoteTransport {
    Local {
        child: Arc<AsyncMutex<Option<Child>>>,
    },
    Wsl {
        distro: String,
        child: Arc<AsyncMutex<Option<Child>>>,
    },
    Ssh {
        ssh: Arc<client::Handle<ssh::VerifyHost>>,
        forward: JoinHandle<()>,
    },
}

enum RemoteStdin {
    Child(Arc<AsyncMutex<Option<ChildStdin>>>),
    Ssh(ChannelWriteHalf<client::Msg>),
}

impl RemoteStdin {
    async fn send_bytes(&self, bytes: Vec<u8>) -> Result<()> {
        match self {
            RemoteStdin::Child(stdin) => {
                let mut guard = stdin.lock().await;
                let writer = guard
                    .as_mut()
                    .context("Language server stdin is already closed.")?;
                writer.write_all(&bytes).await?;
                writer.flush().await?;
                Ok(())
            }
            RemoteStdin::Ssh(writer) => writer
                .data_bytes(bytes)
                .await
                .map_err(anyhow::Error::from),
        }
    }

    async fn eof(&self) -> Result<()> {
        match self {
            RemoteStdin::Child(stdin) => {
                stdin.lock().await.take();
                Ok(())
            }
            RemoteStdin::Ssh(writer) => writer.eof().await.map_err(anyhow::Error::from),
        }
    }
}

pub struct Remote {
    transport: RemoteTransport,
    stdin: RemoteStdin,
    state: Arc<Mutex<LaunchState>>,
    reader: JoinHandle<()>,
    http: OnceCell<Client>,
    base: String,
    csrf: String,
    remote_port: u16,
    version: String,
    data_dir_mode: DataDirMode,
}

impl Drop for Remote {
    fn drop(&mut self) {
        self.reader.abort();
        match &self.transport {
            RemoteTransport::Local { child } | RemoteTransport::Wsl { child, .. } => {
                if let Ok(mut guard) = child.try_lock()
                    && let Some(mut proc) = guard.take()
                {
                    let _ = proc.start_kill();
                } else if let Ok(runtime) = tokio::runtime::Handle::try_current() {
                    let child = child.clone();
                    runtime.spawn(async move {
                        if let Some(mut proc) = child.lock().await.take() {
                            let _ = proc.kill().await;
                        }
                    });
                }
            }
            RemoteTransport::Ssh { ssh, forward } => {
                forward.abort();
                let ssh = ssh.clone();
                if let Ok(runtime) = tokio::runtime::Handle::try_current() {
                    runtime.spawn(async move {
                        let _ = ssh
                            .disconnect(russh::Disconnect::ByApplication, "", "en")
                            .await;
                    });
                }
            }
        }
    }
}

fn https_port(line: &str) -> Option<u16> {
    let tail = line.split_once(" for HTTPS (gRPC)")?.0;
    tail.split_whitespace()
        .last()?
        .parse()
        .ok()
        .filter(|port| *port > 0)
}

enum LaunchLine {
    Port(u16),
    Version(String),
    OAuth(String),
    Error(String),
}

fn launch_line(line: &str) -> Option<LaunchLine> {
    if let Some(port) = https_port(line) {
        return Some(LaunchLine::Port(port));
    }
    if let Some(error) = line.strip_prefix("AGD_ERROR: ") {
        return Some(LaunchLine::Error(error.to_owned()));
    }
    if let Some(version) = line.strip_prefix("AGD_VERSION: ") {
        let trimmed = version.trim();
        if !trimmed.is_empty() {
            return Some(LaunchLine::Version(trimmed.to_owned()));
        }
    }
    if let Some(start) = line.find("https://accounts.google.com/") {
        let end = line[start..]
            .find(|c: char| c.is_whitespace() || c.is_control())
            .unwrap_or(line.len() - start);
        if let Ok(url) = Url::parse(&line[start..start + end])
            && url.host_str() == Some("accounts.google.com")
        {
            return Some(LaunchLine::OAuth(url.into()));
        }
    }
    None
}

fn validate_callback(oauth: &str, callback: &str) -> Result<()> {
    let oauth = Url::parse(oauth)?;
    let query = |url: &Url, key: &str| {
        url.query_pairs()
            .find(|(k, _)| k == key)
            .map(|(_, v)| v.into_owned())
    };
    let expected =
        Url::parse(&query(&oauth, "redirect_uri").context("Missing OAuth redirect URI")?)?;
    let callback = Url::parse(callback)
        .map_err(|_| anyhow::anyhow!("Paste the complete callback URL from your browser."))?;
    if callback.scheme() != "http"
        || callback.host_str() != Some("localhost")
        || callback.port() != expected.port()
        || callback.path() != expected.path()
        || !callback.username().is_empty()
        || callback.password().is_some()
        || callback.fragment().is_some()
        || query(&callback, "code").is_none_or(|code| code.is_empty())
        || query(&callback, "state").filter(|state| !state.is_empty()) != query(&oauth, "state")
        || query(&oauth, "state").is_none()
    {
        bail!("The callback must come from this host’s current sign-in attempt.");
    }
    Ok(())
}

fn parse_pem_certificate(text: &str) -> Result<Certificate> {
    let start = text
        .find("-----BEGIN CERTIFICATE-----")
        .context("Cannot read the language server TLS certificate")?;
    let end = text[start..]
        .find("-----END CERTIFICATE-----")
        .context("Incomplete language server TLS certificate")?;
    Ok(Certificate::from_pem(
        text[start..start + end + "-----END CERTIFICATE-----".len()].as_bytes(),
    )?)
}

async fn read_certificate_ssh(
    ssh: &client::Handle<ssh::VerifyHost>,
    port: u16,
) -> Result<Certificate> {
    let mut channel = ssh.channel_open_session().await?;
    channel
        .exec(
            true,
            format!(
                "timeout 4s openssl s_client -connect 127.0.0.1:{port} -showcerts </dev/null 2>/dev/null"
            ),
        )
        .await?;
    let mut bytes = Vec::new();
    while let Some(event) = channel.wait().await {
        match event {
            ChannelMsg::Data { data } if bytes.len() + data.len() < 64 * 1024 => {
                bytes.extend_from_slice(&data)
            }
            ChannelMsg::Eof | ChannelMsg::Close => break,
            _ => {}
        }
    }
    parse_pem_certificate(&String::from_utf8_lossy(&bytes))
}

#[derive(Debug)]
struct CaptureCertVerifier {
    captured: Arc<Mutex<Option<Vec<u8>>>>,
}

impl ServerCertVerifier for CaptureCertVerifier {
    fn verify_server_cert(
        &self,
        end_entity: &CertificateDer<'_>,
        _intermediates: &[CertificateDer<'_>],
        _server_name: &ServerName<'_>,
        _ocsp_response: &[u8],
        _now: UnixTime,
    ) -> std::result::Result<ServerCertVerified, rustls::Error> {
        *self.captured.lock().unwrap() = Some(end_entity.as_ref().to_vec());
        // Stop handshake immediately once leaf cert DER is captured.
        Err(rustls::Error::General("certificate captured".into()))
    }

    fn verify_tls12_signature(
        &self,
        _message: &[u8],
        _cert: &CertificateDer<'_>,
        _dss: &DigitallySignedStruct,
    ) -> std::result::Result<HandshakeSignatureValid, rustls::Error> {
        Err(rustls::Error::General("unreachable".into()))
    }

    fn verify_tls13_signature(
        &self,
        _message: &[u8],
        _cert: &CertificateDer<'_>,
        _dss: &DigitallySignedStruct,
    ) -> std::result::Result<HandshakeSignatureValid, rustls::Error> {
        Err(rustls::Error::General("unreachable".into()))
    }

    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        #[allow(deprecated)]
        rustls::crypto::ring::default_provider()
            .signature_verification_algorithms
            .supported_schemes()
    }
}

async fn read_certificate_local_tls(port: u16) -> Result<Certificate> {
    let captured = Arc::new(Mutex::new(None));
    let verifier = Arc::new(CaptureCertVerifier {
        captured: captured.clone(),
    });
    #[allow(deprecated)]
    let provider = Arc::new(rustls::crypto::ring::default_provider());
    let config = rustls::ClientConfig::builder_with_provider(provider)
    .with_safe_default_protocol_versions()
    .context("Configuring TLS probe")?
    .dangerous()
    .with_custom_certificate_verifier(verifier)
    .with_no_client_auth();
    let connector = TlsConnector::from(Arc::new(config));
    let tcp = TcpStream::connect(("127.0.0.1", port))
        .await
        .with_context(|| format!("Connecting to local language server port {port}"))?;
    let server_name = ServerName::IpAddress(IpAddr::V4(std::net::Ipv4Addr::LOCALHOST).into());
    let _ = connector.connect(server_name, tcp).await;
    let der = captured
        .lock()
        .unwrap()
        .take()
        .context("Cannot read the local language server TLS certificate")?;
    Certificate::from_der(&der).context("Parsing local language server TLS certificate")
}

#[cfg(unix)]
async fn read_certificate_local_openssl(port: u16) -> Result<Certificate> {
    let output = hidden_command("sh")
        .args([
            "-c",
            &format!(
                "timeout 4s openssl s_client -connect 127.0.0.1:{port} -showcerts </dev/null 2>/dev/null"
            ),
        ])
        .kill_on_drop(true)
        .output()
        .await?;
    parse_pem_certificate(&String::from_utf8_lossy(&output.stdout))
}

async fn read_certificate_wsl(distro: &str, port: u16) -> Result<Certificate> {
    if let Ok(output) = hidden_command("wsl.exe")
        .args([
            "-d",
            distro,
            "--exec",
            "sh",
            "-c",
            &format!(
                "timeout 4s openssl s_client -connect 127.0.0.1:{port} -showcerts </dev/null 2>/dev/null"
            ),
        ])
        .kill_on_drop(true)
        .output()
        .await
        && let Ok(cert) = parse_pem_certificate(&String::from_utf8_lossy(&output.stdout))
    {
        return Ok(cert);
    }
    read_certificate_local_tls(port).await
}

async fn read_certificate_local(port: u16) -> Result<Certificate> {
    #[cfg(unix)]
    {
        if let Ok(cert) = read_certificate_local_openssl(port).await {
            return Ok(cert);
        }
    }
    read_certificate_local_tls(port).await
}

fn process_line(
    line: &str,
    is_stderr: bool,
    port: &mut Option<u16>,
    version: &mut Option<String>,
    monitor: &Arc<Mutex<LaunchState>>,
    port_tx: &mut Option<oneshot::Sender<(u16, String)>>,
) {
    let trimmed = line.trim();
    if is_stderr && !trimmed.is_empty() {
        monitor.lock().unwrap().last_stderr = Some(trimmed.to_owned());
    }
    match launch_line(trimmed) {
        Some(LaunchLine::Port(value)) => *port = Some(value),
        Some(LaunchLine::Version(value)) => *version = Some(value),
        Some(LaunchLine::OAuth(url)) => {
            let mut state = monitor.lock().unwrap();
            if state.oauth_url.as_ref() != Some(&url) {
                state.oauth_url = Some(url);
                state.callback_sent = false;
            }
        }
        Some(LaunchLine::Error(error)) => monitor.lock().unwrap().error = Some(error),
        None => {}
    }
    if let (Some(p), Some(v)) = (*port, version.as_ref())
        && let Some(tx) = port_tx.take()
    {
        let _ = tx.send((p, v.clone()));
    }
}

fn spawn_child_monitor(
    stdout: tokio::process::ChildStdout,
    stderr: tokio::process::ChildStderr,
    known_version: Option<String>,
    monitor: Arc<Mutex<LaunchState>>,
    port_tx: oneshot::Sender<(u16, String)>,
) -> JoinHandle<()> {
    tokio::spawn(async move {
        let mut port_tx = Some(port_tx);
        let mut port = None;
        let mut version = known_version;
        let mut out_lines = BufReader::new(stdout).lines();
        let mut err_lines = BufReader::new(stderr).lines();
        let mut out_done = false;
        let mut err_done = false;

        while !out_done || !err_done {
            tokio::select! {
                line = out_lines.next_line(), if !out_done => {
                    match line {
                        Ok(Some(text)) => process_line(&text, false, &mut port, &mut version, &monitor, &mut port_tx),
                        _ => out_done = true,
                    }
                }
                line = err_lines.next_line(), if !err_done => {
                    match line {
                        Ok(Some(text)) => process_line(&text, true, &mut port, &mut version, &monitor, &mut port_tx),
                        _ => err_done = true,
                    }
                }
            }
        }
        monitor.lock().unwrap().closed = true;
    })
}

#[cfg(windows)]
fn rename_local_windows(source: &str, target: &str, directory: bool) -> u32 {
    let src = Path::new(source);
    let dst = Path::new(target);
    let Ok(meta) = std::fs::symlink_metadata(src) else {
        return 3;
    };
    if meta.file_type().is_symlink() || meta.is_dir() != directory {
        return 3;
    }
    if std::fs::symlink_metadata(dst).is_ok() {
        return 4;
    }
    match std::fs::rename(src, dst) {
        Ok(()) => 0,
        Err(_) => {
            if std::fs::symlink_metadata(dst).is_ok() {
                4
            } else {
                1
            }
        }
    }
}

impl Remote {
    pub async fn connect_target(
        target: ResolvedTarget,
        ls_manager: &LsManager,
        custom_path: Option<&str>,
        data_dir_mode: DataDirMode,
    ) -> Result<Self> {
        Self::connect_target_version(target, ls_manager, "", custom_path, data_dir_mode).await
    }

    pub async fn connect_target_version(
        target: ResolvedTarget,
        ls_manager: &LsManager,
        version: &str,
        custom_path: Option<&str>,
        data_dir_mode: DataDirMode,
    ) -> Result<Self> {
        let host_alias = target.host.alias.clone();
        match target.transport {
            TargetTransport::Local => {
                Box::pin(Self::connect_local(
                    &host_alias,
                    ls_manager,
                    version,
                    custom_path,
                    data_dir_mode,
                ))
                .await
            }
            TargetTransport::Wsl { distro } => {
                Box::pin(Self::connect_wsl(
                    &host_alias,
                    distro,
                    version,
                    custom_path,
                    data_dir_mode,
                ))
                .await
            }
            TargetTransport::Ssh(settings) => {
                Box::pin(Self::connect_ssh_version(
                    settings,
                    version,
                    custom_path,
                    data_dir_mode,
                ))
                .await
            }
        }
    }

    async fn connect_local(
        host_alias: &str,
        ls_manager: &LsManager,
        version: &str,
        custom_path: Option<&str>,
        data_dir_mode: DataDirMode,
    ) -> Result<Self> {
        if data_dir_mode == DataDirMode::Shared
            && let Some(process) = detect_official_conflict_local(None, false).await
        {
            return Err(official_conflict_error(host_alias, &process));
        }

        let requested = (!version.trim().is_empty()).then_some(version.trim());
        let (binary_path, resolved_version) = ls_manager
            .resolve_local_launch_binary(requested, custom_path)
            .await?;

        let csrf = Uuid::new_v4().to_string();
        let override_version = if resolved_version == "custom" {
            latest_version()
        } else {
            resolved_version.as_str()
        };

        let mut cmd = hidden_command(&binary_path.to_string_lossy());
        cmd.args([
            "--standalone",
            "--https_server_port=0",
            &format!("--csrf_token={csrf}"),
            &format!("--app_data_dir={}", data_dir_mode.app_data_dir_name()),
            "--disable_telemetry",
            "--override_ide_name=antigravity",
            "--subclient_type=hub",
            &format!("--override_ide_version={override_version}"),
            "--override_user_agent_name=antigravity",
            "--api_server_url=https://generativelanguage.googleapis.com",
            "--cloud_code_endpoint=https://daily-cloudcode-pa.googleapis.com",
        ])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);

        let mut child = cmd.spawn().with_context(|| {
            format!(
                "Launching local language server {}",
                binary_path.display()
            )
        })?;
        let stdin = child.stdin.take().context("Missing local LS stdin")?;
        let stdout = child.stdout.take().context("Missing local LS stdout")?;
        let stderr = child.stderr.take().context("Missing local LS stderr")?;

        let state = Arc::new(Mutex::new(LaunchState::default()));
        let (port_tx, port_rx) = oneshot::channel();
        let reader = spawn_child_monitor(
            stdout,
            stderr,
            Some(resolved_version),
            state.clone(),
            port_tx,
        );

        let stdin = RemoteStdin::Child(Arc::new(AsyncMutex::new(Some(stdin))));
        let (remote_port, version) = match timeout(Duration::from_secs(90), port_rx).await {
            Ok(Ok(launch)) => launch,
            result => {
                reader.abort();
                let _ = stdin.eof().await;
                let _ = child.kill().await;
                if result.is_err() {
                    bail!("Timed out starting the local language server.");
                }
                let guard = state.lock().unwrap();
                let message = guard
                    .error
                    .as_deref()
                    .or(guard.last_stderr.as_deref())
                    .unwrap_or("The local language server exited before opening its HTTPS listener.");
                bail!("{message}");
            }
        };

        Ok(Self {
            transport: RemoteTransport::Local {
                child: Arc::new(AsyncMutex::new(Some(child))),
            },
            stdin,
            state,
            reader,
            http: OnceCell::new(),
            base: format!("https://127.0.0.1:{remote_port}"),
            csrf,
            remote_port,
            version,
            data_dir_mode,
        })
    }

    async fn connect_wsl(
        host_alias: &str,
        distro: String,
        version: &str,
        custom_path: Option<&str>,
        data_dir_mode: DataDirMode,
    ) -> Result<Self> {
        if data_dir_mode == DataDirMode::Shared
            && let Some(process) = detect_official_conflict_wsl(&distro, None).await
        {
            return Err(official_conflict_error(host_alias, &process));
        }

        let csrf = Uuid::new_v4().to_string();
        let args = setup_args(
            "launch",
            version,
            &csrf,
            custom_path.unwrap_or(""),
            data_dir_mode.app_data_dir_name(),
        );
        let mut cmd = hidden_command("wsl.exe");
        cmd.args(["-d", &distro, "--exec"])
            .args(&args)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);

        let mut child = cmd
            .spawn()
            .with_context(|| format!("Launching language server in WSL '{distro}'"))?;
        let stdin = child.stdin.take().context("Missing WSL LS stdin")?;
        let stdout = child.stdout.take().context("Missing WSL LS stdout")?;
        let stderr = child.stderr.take().context("Missing WSL LS stderr")?;

        let state = Arc::new(Mutex::new(LaunchState::default()));
        let (port_tx, port_rx) = oneshot::channel();
        let reader = spawn_child_monitor(stdout, stderr, None, state.clone(), port_tx);

        let stdin = RemoteStdin::Child(Arc::new(AsyncMutex::new(Some(stdin))));
        let (remote_port, version) = match timeout(Duration::from_secs(380), port_rx).await {
            Ok(Ok(launch)) => launch,
            result => {
                reader.abort();
                let _ = stdin.eof().await;
                let _ = child.kill().await;
                if result.is_err() {
                    bail!("Timed out installing or starting the WSL language server.");
                }
                let guard = state.lock().unwrap();
                let message = guard
                    .error
                    .as_deref()
                    .or(guard.last_stderr.as_deref())
                    .unwrap_or("The WSL language server exited before opening its HTTPS listener.");
                bail!("{message}");
            }
        };

        Ok(Self {
            transport: RemoteTransport::Wsl {
                distro,
                child: Arc::new(AsyncMutex::new(Some(child))),
            },
            stdin,
            state,
            reader,
            http: OnceCell::new(),
            base: format!("https://127.0.0.1:{remote_port}"),
            csrf,
            remote_port,
            version,
            data_dir_mode,
        })
    }

    async fn connect_ssh_version(
        settings: ssh::SshSettings,
        version: &str,
        custom_path: Option<&str>,
        data_dir_mode: DataDirMode,
    ) -> Result<Self> {
        let host_alias = settings.host.alias.clone();
        let ssh = Arc::new(
            timeout(Duration::from_secs(25), Box::pin(ssh::connect(settings)))
                .await
                .context("Timed out connecting to SSH host")??,
        );
        if data_dir_mode == DataDirMode::Shared
            && let Some(process) = detect_official_conflict_ssh(&ssh, None).await
        {
            let _ = ssh
                .disconnect(russh::Disconnect::ByApplication, "", "en")
                .await;
            return Err(official_conflict_error(&host_alias, &process));
        }
        let channel = ssh.channel_open_session().await?;
        let csrf = Uuid::new_v4().to_string();
        channel
            .exec(
                true,
                setup_command(
                    "launch",
                    version,
                    &csrf,
                    custom_path.unwrap_or(""),
                    data_dir_mode.app_data_dir_name(),
                ),
            )
            .await?;
        let (mut output, stdin) = channel.split();
        let state = Arc::new(Mutex::new(LaunchState::default()));
        let monitor = state.clone();
        let (port_tx, port_rx) = oneshot::channel();
        let reader = tokio::spawn(async move {
            let mut port_tx = Some(port_tx);
            let mut port = None;
            let mut version = None;
            let mut buffers = [Vec::new(), Vec::new()];
            while let Some(event) = output.wait().await {
                let (data, index) = match event {
                    ChannelMsg::Data { data } => (data, 0),
                    ChannelMsg::ExtendedData { data, .. } => (data, 1),
                    ChannelMsg::Close | ChannelMsg::Failure => break,
                    _ => continue,
                };
                for &byte in &data[..] {
                    if byte == b'\n' {
                        let line = String::from_utf8_lossy(&buffers[index]);
                        process_line(
                            &line,
                            index == 1,
                            &mut port,
                            &mut version,
                            &monitor,
                            &mut port_tx,
                        );
                        buffers[index].clear();
                    } else if buffers[index].len() < 65_536 {
                        buffers[index].push(byte);
                    }
                }
            }
            monitor.lock().unwrap().closed = true;
        });

        let stdin = RemoteStdin::Ssh(stdin);
        let (remote_port, version) = match timeout(Duration::from_secs(380), port_rx).await {
            Ok(Ok(launch)) => launch,
            result => {
                reader.abort();
                let _ = stdin.eof().await;
                if result.is_err() {
                    bail!("Timed out installing or starting the language server.");
                }
                let guard = state.lock().unwrap();
                let message = guard
                    .error
                    .as_deref()
                    .or(guard.last_stderr.as_deref())
                    .unwrap_or("The language server exited before opening its HTTPS listener.");
                bail!("{message}");
            }
        };

        let listener = match TcpListener::bind(("127.0.0.1", 0)).await {
            Ok(result) => result,
            Err(err) => {
                reader.abort();
                let _ = stdin.eof().await;
                return Err(err.into());
            }
        };
        let base = format!("https://{}", listener.local_addr()?);
        let session = ssh.clone();
        let forward = tokio::spawn(async move {
            while let Ok((mut socket, peer)) = listener.accept().await {
                let session = session.clone();
                tokio::spawn(async move {
                    let channel = session
                        .channel_open_direct_tcpip(
                            "127.0.0.1",
                            remote_port.into(),
                            peer.ip().to_string(),
                            peer.port().into(),
                        )
                        .await;
                    drop(session);
                    if let Ok(channel) = channel {
                        let mut stream = channel.into_stream();
                        let _ = tokio::io::copy_bidirectional(&mut socket, &mut stream).await;
                    }
                });
            }
        });

        Ok(Self {
            transport: RemoteTransport::Ssh { ssh, forward },
            stdin,
            state,
            reader,
            http: OnceCell::new(),
            base,
            csrf,
            remote_port,
            version,
            data_dir_mode,
        })
    }

    pub fn version(&self) -> &str {
        &self.version
    }

    pub fn data_dir_mode(&self) -> DataDirMode {
        self.data_dir_mode
    }

    pub fn app_data_dir(&self) -> &'static str {
        self.data_dir_mode.app_data_dir_name()
    }

    pub async fn check_official_conflict(&self, host_alias: &str) -> Option<OfficialConflict> {
        if self.data_dir_mode != DataDirMode::Shared {
            return None;
        }
        let process = match &self.transport {
            RemoteTransport::Local { .. } => {
                detect_official_conflict_local(Some(self.csrf.as_str()), true).await
            }
            RemoteTransport::Wsl { distro, .. } => {
                detect_official_conflict_wsl(distro, Some(self.csrf.as_str())).await
            }
            RemoteTransport::Ssh { ssh, .. } => {
                detect_official_conflict_ssh(ssh, Some(self.csrf.as_str())).await
            }
        }?;
        Some(OfficialConflict {
            host: host_alias.to_owned(),
            process: process.clone(),
            reason: format!(
                "检测到官方 Antigravity（{process}）已启动，与当前共享模式共用官方数据目录。为避免历史记录库并发写冲突，建议安全断开当前客户端或关闭官方客户端。"
            ),
        })
    }

    pub async fn list_disk_conversation_ids(&self, limit: usize) -> Vec<String> {
        if limit == 0 {
            return Vec::new();
        }
        let dir_name = self.app_data_dir();
        match &self.transport {
            RemoteTransport::Local { .. } => {
                let Some(home) = std::env::home_dir() else {
                    return Vec::new();
                };
                let conv_dir = home.join(".gemini").join(dir_name).join("conversations");
                tokio::task::spawn_blocking(move || -> Vec<String> {
                    let Ok(entries) = std::fs::read_dir(&conv_dir) else {
                        return Vec::new();
                    };
                    let mut rows: Vec<(std::time::SystemTime, String)> = Vec::new();
                    for entry in entries.flatten() {
                        let name = entry.file_name();
                        let Some(name_str) = name.to_str() else {
                            continue;
                        };
                        let Some(stem) = name_str.strip_suffix(".pb") else {
                            continue;
                        };
                        let Ok(id) = chat::validate_cascade_id(stem) else {
                            continue;
                        };
                        let mtime = entry
                            .metadata()
                            .and_then(|m| m.modified())
                            .unwrap_or(std::time::UNIX_EPOCH);
                        rows.push((mtime, id.to_owned()));
                    }
                    rows.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.cmp(&b.1)));
                    rows.into_iter().take(limit).map(|(_, id)| id).collect()
                })
                .await
                .unwrap_or_default()
            }
            RemoteTransport::Wsl { distro, .. } => {
                let script = r#"dir="$HOME/.gemini/$1/conversations"; [ -d "$dir" ] || exit 0; ls -1t -- "$dir"/*.pb 2>/dev/null | head -n "$2""#;
                let limit_str = limit.to_string();
                let Ok(Ok(out)) = timeout(
                    Duration::from_secs(5),
                    hidden_command("wsl.exe")
                        .args([
                            "-d",
                            distro,
                            "--exec",
                            "sh",
                            "-c",
                            script,
                            "antigravity-conv",
                            dir_name,
                            &limit_str,
                        ])
                        .kill_on_drop(true)
                        .output(),
                )
                .await
                else {
                    return Vec::new();
                };
                parse_pb_conversation_ids(&String::from_utf8_lossy(&out.stdout), limit)
            }
            RemoteTransport::Ssh { ssh, .. } => {
                let cmd = shell_words::join([
                    "sh",
                    "-c",
                    r#"dir="$HOME/.gemini/$1/conversations"; [ -d "$dir" ] || exit 0; ls -1t -- "$dir"/*.pb 2>/dev/null | head -n "$2""#,
                    "antigravity-conv",
                    dir_name,
                    &limit.to_string(),
                ]);
                let Ok(Ok((_, stdout, _))) =
                    timeout(Duration::from_secs(6), ssh::exec_output(ssh, &cmd)).await
                else {
                    return Vec::new();
                };
                parse_pb_conversation_ids(&stdout, limit)
            }
        }
    }

    async fn setup(&self, action: &str, version: &str) -> Result<()> {
        let app_data_dir = self.app_data_dir();
        match &self.transport {
            RemoteTransport::Ssh { ssh, .. } => timeout(Duration::from_secs(380), async {
                let mut channel = ssh.channel_open_session().await?;
                channel
                    .exec(true, setup_command(action, version, "", "", app_data_dir))
                    .await?;
                let mut errors = Vec::new();
                while let Some(event) = channel.wait().await {
                    match event {
                        ChannelMsg::ExitStatus { exit_status: 0 } => return Ok(()),
                        ChannelMsg::ExitStatus { .. }
                        | ChannelMsg::Failure
                        | ChannelMsg::Close => break,
                        ChannelMsg::ExtendedData { data, .. } if errors.len() < 4096 => {
                            errors
                                .extend_from_slice(&data[..data.len().min(4096 - errors.len())]);
                        }
                        _ => {}
                    }
                }
                let output = String::from_utf8_lossy(&errors);
                bail!(
                    "{}",
                    output
                        .lines()
                        .find_map(|line| line.strip_prefix("AGD_ERROR: "))
                        .unwrap_or("Could not prepare the language server upgrade.")
                )
            })
            .await
            .context("Timed out preparing the language server upgrade")?,
            RemoteTransport::Wsl { distro, .. } => {
                let args = setup_args(action, version, "", "", app_data_dir);
                let output = timeout(
                    Duration::from_secs(380),
                    hidden_command("wsl.exe")
                        .args(["-d", distro, "--exec"])
                        .args(&args)
                        .kill_on_drop(true)
                        .output(),
                )
                .await
                .context("Timed out preparing WSL language server upgrade")??;
                if output.status.success() {
                    return Ok(());
                }
                let stderr = String::from_utf8_lossy(&output.stderr);
                bail!(
                    "{}",
                    stderr
                        .lines()
                        .find_map(|line| line.strip_prefix("AGD_ERROR: "))
                        .unwrap_or("Could not prepare the WSL language server upgrade.")
                )
            }
            RemoteTransport::Local { .. } => {
                // Local staging/activation is handled via LsManager directly.
                Ok(())
            }
        }
    }

    pub async fn stage_upgrade(&self, ls_manager: &LsManager) -> Result<()> {
        match &self.transport {
            RemoteTransport::Local { .. } => {
                ls_manager
                    .resolve_local_launch_binary(Some(latest_version()), None)
                    .await?;
                Ok(())
            }
            _ => self.setup("stage", latest_version()).await,
        }
    }

    pub async fn activate_version(&self, ls_manager: &LsManager, target: &ResolvedTarget) -> Result<()> {
        match &self.transport {
            RemoteTransport::Local { .. } => {
                ls_manager.write_active_marker(target, self.version()).await
            }
            _ => self.setup("activate", self.version()).await,
        }
    }

    pub async fn stop_for_upgrade(&self) -> Result<()> {
        let _ = self.stdin.eof().await;
        match &self.transport {
            RemoteTransport::Local { child } => {
                if let Some(mut proc) = child.lock().await.take() {
                    let _ = proc.kill().await;
                    let _ = proc.wait().await;
                }
                self.state.lock().unwrap().closed = true;
                self.reader.abort();
                Ok(())
            }
            RemoteTransport::Wsl { .. } | RemoteTransport::Ssh { .. } => {
                let _ = timeout(Duration::from_secs(15), async {
                    while !self.closed() {
                        tokio::time::sleep(Duration::from_millis(50)).await;
                    }
                })
                .await;
                self.close().await
            }
        }
    }

    pub fn closed(&self) -> bool {
        let ssh_closed = matches!(&self.transport, RemoteTransport::Ssh { ssh, .. } if ssh.is_closed());
        ssh_closed || self.state.lock().unwrap().closed
    }

    pub(crate) async fn rename_entry(
        &self,
        source: &str,
        target: &str,
        directory: bool,
        shell_command: String,
    ) -> Result<u32> {
        match &self.transport {
            RemoteTransport::Ssh { ssh, .. } => timeout(Duration::from_secs(30), async {
                let mut channel = ssh.channel_open_session().await?;
                channel.exec(true, shell_command).await?;
                while let Some(event) = channel.wait().await {
                    match event {
                        ChannelMsg::ExitStatus { exit_status } => return Ok(exit_status),
                        ChannelMsg::Failure | ChannelMsg::Close => break,
                        _ => (),
                    }
                }
                bail!("renameFailed")
            })
            .await
            .context("renameFailed")?,
            RemoteTransport::Wsl { distro, .. } => {
                let output = timeout(
                    Duration::from_secs(30),
                    hidden_command("wsl.exe")
                        .args(["-d", distro, "--exec", "sh", "-c", &shell_command])
                        .kill_on_drop(true)
                        .output(),
                )
                .await
                .context("renameFailed")?
                .context("renameFailed")?;
                Ok(output.status.code().unwrap_or(1) as u32)
            }
            RemoteTransport::Local { .. } => {
                #[cfg(unix)]
                {
                    let _ = (source, target, directory);
                    let output = timeout(
                        Duration::from_secs(30),
                        hidden_command("sh")
                            .args(["-c", &shell_command])
                            .kill_on_drop(true)
                            .output(),
                    )
                    .await
                    .context("renameFailed")?
                    .context("renameFailed")?;
                    Ok(output.status.code().unwrap_or(1) as u32)
                }
                #[cfg(windows)]
                {
                    let _ = shell_command;
                    let src = source.to_owned();
                    let dst = target.to_owned();
                    let code = tokio::task::spawn_blocking(move || {
                        rename_local_windows(&src, &dst, directory)
                    })
                    .await
                    .context("renameFailed")?;
                    Ok(code)
                }
            }
        }
    }

    pub async fn close(&self) -> Result<()> {
        let _ = self.stdin.eof().await;
        self.state.lock().unwrap().closed = true;
        match &self.transport {
            RemoteTransport::Local { child } | RemoteTransport::Wsl { child, .. } => {
                if let Some(mut proc) = child.lock().await.take() {
                    // Allow language_server a brief moment after stdin EOF to flush .pb/DB state cleanly.
                    if timeout(Duration::from_millis(700), proc.wait()).await.is_err() {
                        let _ = proc.kill().await;
                        let _ = proc.wait().await;
                    }
                }
                self.reader.abort();
                Ok(())
            }
            RemoteTransport::Ssh { ssh, forward } => {
                self.reader.abort();
                forward.abort();
                let _ = ssh
                    .disconnect(russh::Disconnect::ByApplication, "", "en")
                    .await;
                Ok(())
            }
        }
    }

    pub fn oauth_url(&self) -> Option<String> {
        self.state.lock().unwrap().oauth_url.clone()
    }

    pub fn waiting_for_callback(&self) -> bool {
        self.state.lock().unwrap().waiting_for_callback()
    }

    pub fn callback_sent(&self) -> bool {
        self.state.lock().unwrap().callback_sent
    }

    pub async fn submit_callback(&self, callback: &str) -> Result<()> {
        let callback = callback.trim();
        if callback.len() > 8192 || callback.chars().any(char::is_control) {
            bail!("Paste a single complete callback URL.");
        }
        let oauth = self
            .oauth_url()
            .context("This host has not requested sign-in.")?;
        validate_callback(&oauth, callback)?;
        self.stdin
            .send_bytes(format!("{callback}\n").into_bytes())
            .await
            .context("Could not send the callback to the language server")?;
        let mut state = self.state.lock().unwrap();
        if state.oauth_url.as_ref() == Some(&oauth) {
            state.callback_sent = true;
        }
        Ok(())
    }

    async fn read_certificate(&self) -> Result<Certificate> {
        match &self.transport {
            RemoteTransport::Local { .. } => read_certificate_local(self.remote_port).await,
            RemoteTransport::Wsl { distro, .. } => {
                read_certificate_wsl(distro, self.remote_port).await
            }
            RemoteTransport::Ssh { ssh, .. } => read_certificate_ssh(ssh, self.remote_port).await,
        }
    }

    async fn request(&self, method: &str) -> Result<reqwest::RequestBuilder> {
        if self.waiting_for_callback() {
            bail!("The language server starts serving HTTPS after sign-in.");
        }
        let http = self
            .http
            .get_or_try_init(|| async {
                let cert = timeout(Duration::from_secs(5), self.read_certificate())
                    .await
                    .context("Timed out reading the language server TLS certificate")??;
                Client::builder()
                    .tls_built_in_root_certs(false)
                    .add_root_certificate(cert)
                    .no_proxy()
                    .redirect(reqwest::redirect::Policy::none())
                    .connect_timeout(Duration::from_secs(5))
                    .build()
                    .map_err(anyhow::Error::from)
            })
            .await?;
        Ok(http
            .post(format!("{}/{SERVICE}/{method}", self.base))
            .header("Connect-Protocol-Version", "1")
            .header("x-codeium-csrf-token", &self.csrf))
    }

    pub async fn unary(&self, method: &str, body: Value) -> Result<Value> {
        let response = self
            .request(method)
            .await?
            .timeout(Duration::from_secs(20))
            .json(&body)
            .send()
            .await?;
        let status = response.status();
        let data: Value = response
            .json()
            .await
            .with_context(|| format!("{method} returned HTTP {status}"))?;
        if !status.is_success() {
            bail!(
                "{method}: {}",
                data["message"].as_str().unwrap_or(status.as_str())
            );
        }
        Ok(data)
    }

    pub async fn stream(&self, method: &str, body: Vec<u8>) -> Result<Response> {
        Ok(timeout(
            Duration::from_secs(20),
            self.request(method)
                .await?
                .header("Content-Type", "application/connect+json")
                .body(body)
                .send(),
        )
        .await??
        .error_for_status()?)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(all(target_os = "linux", target_arch = "x86_64"))]
    #[test]
    fn staged_language_server_is_selected_only_after_verified_activation() {
        let home = std::env::temp_dir().join(format!("agd-upgrade-{}", Uuid::new_v4()));
        std::fs::create_dir(&home).unwrap();
        let base = home.join(".antigravity-desktop");
        std::fs::create_dir(&base).unwrap();
        let marker = base.join("installed-version");
        let legacy = base.join("language_server-2.40.0");
        std::fs::write(&legacy, "abc").unwrap();
        let artifact = home.join("artifact");
        std::fs::write(&artifact, "bad").unwrap();
        let url = Url::from_file_path(&artifact).unwrap();
        let sha = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";
        let run = |action: &str, version: &str, custom_path: &str| {
            std::process::Command::new("sh")
                .args([
                    "-c",
                    include_str!("install.sh"),
                    "antigravity-desktop",
                    "import sys; print(*sys.argv[1:])",
                    "fake-csrf",
                    action,
                    version,
                    "2.40.1",
                    custom_path,
                    "antigravity",
                    "2.40.0",
                    url.as_str(),
                    sha,
                    "2.40.1",
                    url.as_str(),
                    sha,
                ])
                .env("HOME", &home)
                .output()
                .unwrap()
        };
        let initial = run("launch", "", "");
        assert!(initial.status.success());
        assert!(String::from_utf8_lossy(&initial.stdout).contains("AGD_VERSION: 2.40.0"));
        assert!(!run("stage", "2.40.1", "").status.success());
        assert_eq!(std::fs::read_to_string(&marker).unwrap(), "2.40.0\n");
        std::fs::write(&artifact, "abc").unwrap();
        assert!(run("stage", "2.40.1", "").status.success());
        assert_eq!(std::fs::read_to_string(&marker).unwrap(), "2.40.0\n");
        assert!(run("activate", "2.40.1", "").status.success());
        let upgraded = run("launch", "", "");
        assert!(upgraded.status.success());
        let args = String::from_utf8(upgraded.stdout).unwrap();
        assert!(args.contains("AGD_VERSION: 2.40.1"));
        assert!(args.contains("--override_ide_version=2.40.1"));
        assert!(args.contains("--app_data_dir=antigravity"));
        assert_eq!(std::fs::read(legacy).unwrap(), b"abc");

        // Also supports launching a pre-installed experimental version
        let exp_dir = base.join("versions/2.42.0");
        std::fs::create_dir_all(&exp_dir).unwrap();
        std::fs::write(exp_dir.join("language_server"), "exp-bin").unwrap();
        assert!(run("activate", "2.42.0", "").status.success());
        let exp_out = run("launch", "", "");
        assert!(exp_out.status.success());
        assert!(String::from_utf8_lossy(&exp_out.stdout).contains("AGD_VERSION: 2.42.0"));

        // Also supports custom_path override
        let custom = home.join("custom_ls");
        std::fs::write(&custom, "custom").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&custom, std::fs::Permissions::from_mode(0o700)).unwrap();
        }
        let custom_out = run("launch", "", &custom.to_string_lossy());
        assert!(custom_out.status.success());
        assert!(String::from_utf8_lossy(&custom_out.stdout).contains("AGD_VERSION: custom"));

        std::fs::remove_dir_all(home).unwrap();
    }

    #[test]
    fn identifies_https_port_and_not_other_ports() {
        assert_eq!(
            https_port(
                "server.go:1558] Language server listening on random port at 40000 for HTTPS (gRPC)"
            ),
            Some(40000)
        );
        assert_eq!(
            https_port("Language server listening on random port at 40001 for HTTP"),
            None
        );
    }

    #[test]
    fn launch_line_accepts_experimental_and_custom_versions() {
        match launch_line("AGD_VERSION: 2.42.0") {
            Some(LaunchLine::Version(v)) => assert_eq!(v, "2.42.0"),
            _ => panic!("expected Version"),
        }
        match launch_line("AGD_VERSION: custom") {
            Some(LaunchLine::Version(v)) => assert_eq!(v, "custom"),
            _ => panic!("expected Version"),
        }
    }

    #[test]
    fn callbacks_must_match_remote_oauth_attempt() {
        let oauth = "https://accounts.google.com/o/oauth2/v2/auth?state=abcd&redirect_uri=http%3A%2F%2Flocalhost%3A4444%2Fauth%2Fcallback";
        assert!(
            validate_callback(
                oauth,
                "http://localhost:4444/auth/callback?code=example&state=abcd"
            )
            .is_ok()
        );
        assert!(
            validate_callback(
                oauth,
                "http://localhost:5555/auth/callback?code=example&state=abcd"
            )
            .is_err()
        );
        assert!(
            validate_callback(
                oauth,
                "http://localhost:4444/auth/callback?code=example&state=other"
            )
            .is_err()
        );
    }

    #[test]
    fn a_printed_oauth_url_gates_rpc_until_the_callback_is_sent() {
        let mut state = LaunchState::default();
        assert!(!state.waiting_for_callback());
        state.oauth_url = Some("https://accounts.google.com/".into());
        assert!(state.waiting_for_callback());
        state.callback_sent = true;
        assert!(!state.waiting_for_callback());
    }

    #[test]
    fn detects_only_external_official_language_server_conflicts() {
        assert!(is_conflicting_ls_cmdline(
            r#"C:\Users\me\AppData\Local\Programs\Antigravity\resources\bin\language_server.exe --app_data_dir=antigravity --csrf_token=other"#,
            Some("mine-123"),
        ));
        assert!(!is_conflicting_ls_cmdline(
            r#"C:\Users\me\.antigravity-desktop\versions\2.40.1\language_server.exe --app_data_dir=antigravity --csrf_token=mine-123"#,
            Some("mine-123"),
        ));
        assert!(!is_conflicting_ls_cmdline(
            r#"language_server.exe --app_data_dir=antigravity-desktop --csrf_token=other"#,
            Some("mine-123"),
        ));
        assert!(is_conflicting_ls_cmdline(
            "/home/u/.antigravity-hub-server/bin/language_server --standalone",
            None,
        ));
        assert!(!is_conflicting_ls_cmdline("bash -c echo hello", None));
    }

    #[test]
    fn parses_pb_conversation_ids_deduped_and_bounded() {
        let out = "\
/home/u/.gemini/antigravity/conversations/aaa-111.pb\n\
/home/u/.gemini/antigravity/conversations/bbb-222.pb\n\
/home/u/.gemini/antigravity/conversations/aaa-111.pb\n\
/home/u/.gemini/antigravity/conversations/not-a-pb.txt\n\
/home/u/.gemini/antigravity/conversations/ccc-333.pb\n";
        assert_eq!(parse_pb_conversation_ids(out, 2), ["aaa-111", "bbb-222"]);
    }
}
