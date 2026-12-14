use crate::ssh;
use anyhow::{Context, Result, bail};
use reqwest::{Certificate, Client, Response};
use russh::{ChannelMsg, ChannelWriteHalf, client};
use serde_json::Value;
use std::{
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio::{
    net::TcpListener,
    sync::{OnceCell, oneshot},
    task::JoinHandle,
    time::timeout,
};
use url::Url;
use uuid::Uuid;

const SERVICE: &str = "exa.language_server_pb.LanguageServerService";
const RELEASES: &[(&str, &str, &str)] = &[
    (
        "2.40.0",
        "5902526466359296",
        "00dfc9f2f7f4573eb7fc4c8f3f4d8e4117e135495e697985fd749a0e3fec3ece",
    ),
    (
        "2.40.1",
        "4785096906113024",
        "e5c07aebcdc24f2562035dcc90e30fe02be7899a4c2e77e01289af841d8d5630",
    ),
];

pub fn latest_version() -> &'static str {
    RELEASES.last().unwrap().0
}

fn setup_command(action: &str, version: &str, csrf: &str) -> String {
    let mut command = [
        "sh",
        "-c",
        include_str!("install.sh"),
        "antigravity-desktop",
        include_str!("supervise.py"),
        csrf,
        action,
        version,
        latest_version(),
    ]
    .map(String::from)
    .to_vec();
    for &(version, build, checksum) in RELEASES {
        command.extend([
            version.into(),
            format!(
                "https://storage.googleapis.com/antigravity-public/antigravity-hub/{version}-{build}/unsigned/language_server-linux-x64"
            ),
            checksum.into(),
        ]);
    }
    shell_words::join(command)
}

#[derive(Default)]
struct LaunchState {
    oauth_url: Option<String>,
    callback_sent: bool,
    error: Option<String>,
    closed: bool,
}

impl LaunchState {
    fn waiting_for_callback(&self) -> bool {
        self.oauth_url.is_some() && !self.callback_sent
    }
}

pub struct Remote {
    ssh: Arc<client::Handle<ssh::VerifyHost>>,
    stdin: ChannelWriteHalf<client::Msg>,
    state: Arc<Mutex<LaunchState>>,
    forward: JoinHandle<()>,
    reader: JoinHandle<()>,
    http: OnceCell<Client>,
    base: String,
    csrf: String,
    remote_port: u16,
    version: &'static str,
}

impl Drop for Remote {
    fn drop(&mut self) {
        self.forward.abort();
        self.reader.abort();
        let ssh = self.ssh.clone();
        if let Ok(runtime) = tokio::runtime::Handle::try_current() {
            runtime.spawn(async move {
                let _ = ssh
                    .disconnect(russh::Disconnect::ByApplication, "", "en")
                    .await;
            });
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
    Version(&'static str),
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
        return RELEASES
            .iter()
            .find(|release| release.0 == version)
            .map(|release| LaunchLine::Version(release.0));
    }
    if let Some(start) = line.find("https://accounts.google.com/") {
        let end = line[start..]
            .find(|c: char| c.is_whitespace() || c.is_control())
            .unwrap_or(line.len() - start);
        if let Ok(url) = Url::parse(&line[start..start + end]) {
            if url.host_str() == Some("accounts.google.com") {
                return Some(LaunchLine::OAuth(url.into()));
            }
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

async fn read_certificate(ssh: &client::Handle<ssh::VerifyHost>, port: u16) -> Result<Certificate> {
    let mut channel = ssh.channel_open_session().await?;
    channel.exec(true, format!("timeout 4s openssl s_client -connect 127.0.0.1:{port} -showcerts </dev/null 2>/dev/null")).await?;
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
    let text = String::from_utf8_lossy(&bytes);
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

impl Remote {
    pub async fn connect(alias: &str) -> Result<Self> {
        Self::connect_host(ssh::configured_host(alias).await?).await
    }

    pub async fn connect_host(settings: ssh::Settings) -> Result<Self> {
        Self::connect_host_version(settings, "").await
    }

    pub async fn connect_host_version(settings: ssh::Settings, version: &str) -> Result<Self> {
        let ssh = Arc::new(
            timeout(Duration::from_secs(25), ssh::connect(settings))
                .await
                .context("Timed out connecting to SSH host")??,
        );
        let channel = ssh.channel_open_session().await?;
        let csrf = Uuid::new_v4().to_string();
        channel
            .exec(true, setup_command("launch", version, &csrf))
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
                        match launch_line(line.trim()) {
                            Some(LaunchLine::Port(value)) => port = Some(value),
                            Some(LaunchLine::Version(value)) => version = Some(value),
                            Some(LaunchLine::OAuth(url)) => {
                                let mut state = monitor.lock().unwrap();
                                if state.oauth_url.as_ref() != Some(&url) {
                                    state.oauth_url = Some(url);
                                    state.callback_sent = false;
                                }
                            }
                            Some(LaunchLine::Error(error)) => {
                                monitor.lock().unwrap().error = Some(error)
                            }
                            None => {}
                        }
                        if let (Some(port), Some(version)) = (port, version)
                            && let Some(tx) = port_tx.take()
                        {
                            let _ = tx.send((port, version));
                        }
                        buffers[index].clear();
                    } else if buffers[index].len() < 65_536 {
                        buffers[index].push(byte);
                    }
                }
            }
            monitor.lock().unwrap().closed = true;
        });
        let (remote_port, version) = match timeout(Duration::from_secs(380), port_rx).await {
            Ok(Ok(launch)) => launch,
            result => {
                reader.abort();
                let _ = stdin.eof().await;
                if result.is_err() {
                    bail!("Timed out installing or starting the language server.");
                }
                let message = state.lock().unwrap().error.clone();
                bail!(
                    "{}",
                    message
                        .as_deref()
                        .unwrap_or("The language server exited before opening its HTTPS listener.")
                );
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
            ssh,
            stdin,
            state,
            forward,
            reader,
            http: OnceCell::new(),
            base,
            csrf,
            remote_port,
            version,
        })
    }

    pub fn version(&self) -> &'static str {
        self.version
    }

    async fn setup(&self, action: &str, version: &str) -> Result<()> {
        timeout(Duration::from_secs(380), async {
            let mut channel = self.ssh.channel_open_session().await?;
            channel
                .exec(true, setup_command(action, version, ""))
                .await?;
            let mut errors = Vec::new();
            while let Some(event) = channel.wait().await {
                match event {
                    ChannelMsg::ExitStatus { exit_status: 0 } => return Ok(()),
                    ChannelMsg::ExitStatus { .. } | ChannelMsg::Failure | ChannelMsg::Close => {
                        break;
                    }
                    ChannelMsg::ExtendedData { data, .. } if errors.len() < 4096 => {
                        errors.extend_from_slice(&data[..data.len().min(4096 - errors.len())]);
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
        .context("Timed out preparing the language server upgrade")?
    }

    pub async fn stage_upgrade(&self) -> Result<()> {
        self.setup("stage", latest_version()).await
    }

    pub async fn activate_version(&self) -> Result<()> {
        self.setup("activate", self.version()).await
    }

    pub async fn stop_for_upgrade(&self) -> Result<()> {
        self.stdin.eof().await?;
        timeout(Duration::from_secs(15), async {
            while !self.closed() {
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
        })
        .await
        .context("Timed out stopping the previous language server")?;
        self.close().await
    }

    pub fn closed(&self) -> bool {
        self.ssh.is_closed() || self.state.lock().unwrap().closed
    }

    pub(crate) async fn rename_entry(&self, command: String) -> Result<u32> {
        timeout(Duration::from_secs(30), async {
            let mut channel = self.ssh.channel_open_session().await?;
            channel.exec(true, command).await?;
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
        .context("renameFailed")?
    }

    pub fn ssh(&self) -> Arc<client::Handle<ssh::VerifyHost>> {
        self.ssh.clone()
    }

    pub async fn close(&self) -> Result<()> {
        self.forward.abort();
        let _ = self.stdin.eof().await;
        self.ssh
            .disconnect(russh::Disconnect::ByApplication, "", "en")
            .await?;
        Ok(())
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
            .data_bytes(format!("{callback}\n").into_bytes())
            .await
            .context("Could not send the callback to the remote language server")?;
        let mut state = self.state.lock().unwrap();
        if state.oauth_url.as_ref() == Some(&oauth) {
            state.callback_sent = true;
        }
        Ok(())
    }

    async fn request(&self, method: &str) -> Result<reqwest::RequestBuilder> {
        if self.waiting_for_callback() {
            bail!("The remote language server starts serving HTTPS after sign-in.");
        }
        let http = self
            .http
            .get_or_try_init(|| async {
                let cert = timeout(
                    Duration::from_secs(5),
                    read_certificate(&self.ssh, self.remote_port),
                )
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
        let run = |action: &str, version: &str| {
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
        let initial = run("launch", "");
        assert!(initial.status.success());
        assert!(String::from_utf8_lossy(&initial.stdout).contains("AGD_VERSION: 2.40.0"));
        assert!(!run("stage", "2.40.1").status.success());
        assert_eq!(std::fs::read_to_string(&marker).unwrap(), "2.40.0\n");
        std::fs::write(&artifact, "abc").unwrap();
        assert!(run("stage", "2.40.1").status.success());
        assert_eq!(std::fs::read_to_string(&marker).unwrap(), "2.40.0\n");
        assert!(run("activate", "2.40.1").status.success());
        let upgraded = run("launch", "");
        assert!(upgraded.status.success());
        let args = String::from_utf8(upgraded.stdout).unwrap();
        assert!(args.contains("AGD_VERSION: 2.40.1"));
        assert!(args.contains("--override_ide_version=2.40.1"));
        assert!(args.contains("--app_data_dir=antigravity-desktop"));
        assert_eq!(std::fs::read(legacy).unwrap(), b"abc");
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
}
