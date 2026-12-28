use crate::ssh::{self, ResolvedTarget, TargetTransport};
use anyhow::{Context, Result, bail};
use portable_pty::{ChildKiller, CommandBuilder, MasterPty, PtySize, native_pty_system};
use russh::{ChannelMsg, ChannelWriteHalf, client};
use serde::Serialize;
use std::{
    collections::HashMap,
    io::{Read, Write},
    path::Path,
    sync::{Arc, Mutex as StdMutex},
};
use tokio::{
    sync::{Mutex, broadcast},
    task::JoinHandle,
};
use uuid::Uuid;

const TERMINAL_HISTORY_MAX_BYTES: usize = 64 * 1024;

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum TerminalEvent {
    Output {
        data: String,
    },
    Exit {
        code: Option<u32>,
        reason: Option<String>,
    },
}

struct Utf8StreamDecoder {
    pending: Vec<u8>,
}

impl Utf8StreamDecoder {
    fn new() -> Self {
        Self {
            pending: Vec::new(),
        }
    }

    fn push(&mut self, bytes: &[u8]) -> String {
        self.pending.extend_from_slice(bytes);
        let mut out = String::new();
        loop {
            match std::str::from_utf8(&self.pending) {
                Ok(valid) => {
                    out.push_str(valid);
                    self.pending.clear();
                    break;
                }
                Err(err) => {
                    let valid_up_to = err.valid_up_to();
                    if valid_up_to > 0 {
                        let valid = std::str::from_utf8(&self.pending[..valid_up_to])
                            .expect("valid UTF-8 prefix");
                        out.push_str(valid);
                    }
                    if let Some(invalid_len) = err.error_len() {
                        out.push('\u{FFFD}');
                        self.pending.drain(..valid_up_to + invalid_len);
                    } else {
                        self.pending.drain(..valid_up_to);
                        break;
                    }
                }
            }
        }
        out
    }

    fn flush(&mut self) -> String {
        if self.pending.is_empty() {
            return String::new();
        }
        let out = String::from_utf8_lossy(&self.pending).into_owned();
        self.pending.clear();
        out
    }
}

fn clamp_size(cols: u32, rows: u32) -> (u32, u32) {
    (cols.clamp(2, 1000), rows.clamp(1, 500))
}

fn cwd_shell_command(cwd: &str) -> String {
    format!(
        "cd -- {} 2>/dev/null || true; exec \"${{SHELL:-/bin/sh}}\" -l",
        shell_words::quote(cwd)
    )
}

enum SessionBackend {
    Pty {
        master: Arc<StdMutex<Option<Box<dyn MasterPty + Send>>>>,
        writer: Arc<StdMutex<Option<Box<dyn Write + Send>>>>,
        killer: Arc<StdMutex<Option<Box<dyn ChildKiller + Send + Sync>>>>,
    },
    Ssh {
        writer: ChannelWriteHalf<client::Msg>,
        owned_ssh: Arc<client::Handle<ssh::VerifyHost>>,
        owns_ssh: bool,
        reader: StdMutex<Option<JoinHandle<()>>>,
    },
}

pub struct TerminalSession {
    host: String,
    backend: SessionBackend,
    history: Arc<StdMutex<String>>,
    broadcaster: broadcast::Sender<TerminalEvent>,
}

fn push_terminal_history(history: &StdMutex<String>, chunk: &str) {
    if chunk.is_empty() {
        return;
    }
    if let Ok(mut buf) = history.lock() {
        buf.push_str(chunk);
        if buf.len() > TERMINAL_HISTORY_MAX_BYTES {
            let mut cut = buf.len() - TERMINAL_HISTORY_MAX_BYTES;
            while cut < buf.len() && !buf.is_char_boundary(cut) {
                cut += 1;
            }
            buf.drain(..cut);
        }
    }
}

impl TerminalSession {
    fn open_pty(
        host: String,
        cmd: CommandBuilder,
        cols: u32,
        rows: u32,
        on_event: impl Fn(TerminalEvent) + Send + 'static,
        on_done: impl FnOnce() + Send + 'static,
    ) -> Result<Self> {
        let (cols, rows) = clamp_size(cols, rows);
        let pty_system = native_pty_system();
        let pair = pty_system
            .openpty(PtySize {
                rows: rows as u16,
                cols: cols as u16,
                pixel_width: 0,
                pixel_height: 0,
            })
            .context("Opening native PTY")?;

        let mut child = pair
            .slave
            .spawn_command(cmd)
            .context("Spawning terminal shell in PTY")?;
        drop(pair.slave);

        let killer = child.clone_killer();
        let mut reader = pair
            .master
            .try_clone_reader()
            .context("Cloning PTY reader")?;
        let writer = pair.master.take_writer().context("Taking PTY writer")?;

        let master = Arc::new(StdMutex::new(Some(pair.master)));
        let writer = Arc::new(StdMutex::new(Some(writer)));
        let killer = Arc::new(StdMutex::new(Some(killer)));

        std::thread::Builder::new()
            .name(format!("pty-reader-{host}"))
            .spawn(move || {
                let mut decoder = Utf8StreamDecoder::new();
                let mut buf = [0u8; 4096];
                loop {
                    match reader.read(&mut buf) {
                        Ok(0) => break,
                        Ok(n) => {
                            let text = decoder.push(&buf[..n]);
                            if !text.is_empty() {
                                on_event(TerminalEvent::Output { data: text });
                            }
                        }
                        Err(_) => break,
                    }
                }
                let tail = decoder.flush();
                if !tail.is_empty() {
                    on_event(TerminalEvent::Output { data: tail });
                }
                let (code, reason) = match child.wait() {
                    Ok(status) => (
                        Some(status.exit_code()),
                        status.signal().map(|sig| format!("signal {sig}")),
                    ),
                    Err(_) => (None, None),
                };
                on_event(TerminalEvent::Exit { code, reason });
                on_done();
            })
            .context("Spawning PTY reader thread")?;

        Ok(Self {
            host,
            backend: SessionBackend::Pty {
                master,
                writer,
                killer,
            },
            history: Arc::new(StdMutex::new(String::new())),
            broadcaster: broadcast::channel(256).0,
        })
    }

    async fn open_dedicated_ssh(
        host: String,
        settings: ssh::SshSettings,
        cwd: Option<&str>,
        cols: u32,
        rows: u32,
        on_event: impl Fn(TerminalEvent) + Send + 'static,
        on_done: impl FnOnce() + Send + 'static,
    ) -> Result<Self> {
        // Prefer opening a PTY channel on the already-authenticated shared SSH connection
        // (avoids re-prompting 2FA/OTP whenever the user opens a terminal). Fall back to
        // a dedicated SSH connection if the host is offline or refuses additional sessions.
        let (ssh, owns_ssh, channel) =
            if let Some((shared_ssh, channel)) = ssh::try_open_shared_session(&settings).await {
                (shared_ssh, false, channel)
            } else {
                let dedicated = Arc::new(Box::pin(ssh::connect(settings)).await?);
                match dedicated
                    .channel_open_session()
                    .await
                    .context("Opening SSH terminal channel")
                {
                    Ok(channel) => (dedicated, true, channel),
                    Err(err) => {
                        let _ = dedicated
                            .disconnect(russh::Disconnect::ByApplication, "", "en")
                            .await;
                        return Err(err);
                    }
                }
            };
        let setup_res = async {
            let (cols, rows) = clamp_size(cols, rows);
            channel
                .request_pty(true, "xterm-256color", cols, rows, 0, 0, &[])
                .await
                .context("Allocating remote PTY")?;
            if let Some(dir) = cwd.map(str::trim).filter(|dir| !dir.is_empty()) {
                channel
                    .exec(true, cwd_shell_command(dir))
                    .await
                    .context("Starting remote shell in project directory")?;
            } else {
                channel
                    .request_shell(true)
                    .await
                    .context("Starting remote shell")?;
            }
            Ok::<_, anyhow::Error>(channel)
        }
        .await;

        let channel = match setup_res {
            Ok(channel) => channel,
            Err(err) => {
                if owns_ssh {
                    let _ = ssh
                        .disconnect(russh::Disconnect::ByApplication, "", "en")
                        .await;
                }
                return Err(err);
            }
        };

        let (mut reader_half, writer) = channel.split();
        let reader_ssh = ssh.clone();
        let reader = tokio::spawn(async move {
            let mut decoder = Utf8StreamDecoder::new();
            let mut exit_code: Option<u32> = None;
            let mut reason: Option<String> = None;
            while let Some(msg) = reader_half.wait().await {
                match msg {
                    ChannelMsg::Data { data } | ChannelMsg::ExtendedData { data, .. } => {
                        let text = decoder.push(&data);
                        if !text.is_empty() {
                            on_event(TerminalEvent::Output { data: text });
                        }
                    }
                    ChannelMsg::ExitStatus { exit_status } => {
                        exit_code = Some(exit_status);
                    }
                    ChannelMsg::ExitSignal { signal_name, .. } => {
                        reason = Some(format!("signal {signal_name:?}"));
                    }
                    ChannelMsg::Close | ChannelMsg::Failure => break,
                    _ => {}
                }
            }
            let tail = decoder.flush();
            if !tail.is_empty() {
                on_event(TerminalEvent::Output { data: tail });
            }
            on_event(TerminalEvent::Exit {
                code: exit_code,
                reason,
            });
            on_done();
            if owns_ssh {
                let _ = reader_ssh
                    .disconnect(russh::Disconnect::ByApplication, "", "en")
                    .await;
            }
        });

        Ok(Self {
            host,
            backend: SessionBackend::Ssh {
                writer,
                owned_ssh: ssh,
                owns_ssh,
                reader: StdMutex::new(Some(reader)),
            },
            history: Arc::new(StdMutex::new(String::new())),
            broadcaster: broadcast::channel(256).0,
        })
    }

    pub async fn write(&self, data: &[u8]) -> Result<()> {
        if data.is_empty() {
            return Ok(());
        }
        match &self.backend {
            SessionBackend::Pty { writer, .. } => {
                let writer = writer.clone();
                let payload = data.to_vec();
                tokio::task::spawn_blocking(move || {
                    let mut guard = writer.lock().unwrap();
                    let stream = guard.as_mut().context("Terminal session is closed.")?;
                    stream.write_all(&payload).context("Writing to local PTY")?;
                    stream.flush().context("Flushing local PTY")?;
                    Ok(())
                })
                .await
                .context("Terminal write task failed")?
            }
            SessionBackend::Ssh { writer, .. } => writer
                .data_bytes(data.to_vec())
                .await
                .context("Writing to SSH terminal"),
        }
    }

    pub async fn resize(&self, cols: u32, rows: u32) -> Result<()> {
        let (cols, rows) = clamp_size(cols, rows);
        match &self.backend {
            SessionBackend::Pty { master, .. } => {
                let master = master.clone();
                tokio::task::spawn_blocking(move || {
                    let guard = master.lock().unwrap();
                    let pty = guard.as_ref().context("Terminal session is closed.")?;
                    pty.resize(PtySize {
                        rows: rows as u16,
                        cols: cols as u16,
                        pixel_width: 0,
                        pixel_height: 0,
                    })
                    .context("Resizing local PTY")
                })
                .await
                .context("Terminal resize task failed")?
            }
            SessionBackend::Ssh { writer, .. } => writer
                .window_change(cols, rows, 0, 0)
                .await
                .context("Resizing SSH terminal"),
        }
    }

    pub async fn close(&self) -> Result<()> {
        match &self.backend {
            SessionBackend::Pty {
                master,
                writer,
                killer,
            } => {
                if let Some(mut killer) = killer.lock().unwrap().take() {
                    let _ = killer.kill();
                }
                writer.lock().unwrap().take();
                master.lock().unwrap().take();
                Ok(())
            }
            SessionBackend::Ssh {
                writer,
                owned_ssh,
                owns_ssh,
                reader,
            } => {
                if let Some(handle) = reader.lock().unwrap().take() {
                    handle.abort();
                }
                let _ = writer.eof().await;
                let _ = writer.close().await;
                if *owns_ssh {
                    let _ = owned_ssh
                        .disconnect(russh::Disconnect::ByApplication, "", "en")
                        .await;
                }
                Ok(())
            }
        }
    }
}

impl Drop for TerminalSession {
    fn drop(&mut self) {
        match &mut self.backend {
            SessionBackend::Pty {
                master,
                writer,
                killer,
            } => {
                if let Some(mut killer) = killer.lock().unwrap().take() {
                    let _ = killer.kill();
                }
                writer.lock().unwrap().take();
                master.lock().unwrap().take();
            }
            SessionBackend::Ssh {
                owned_ssh,
                owns_ssh,
                reader,
                ..
            } => {
                if let Some(handle) = reader.get_mut().unwrap().take() {
                    handle.abort();
                }
                if *owns_ssh {
                    let ssh = owned_ssh.clone();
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
}

fn build_local_shell_command(cwd: Option<&str>) -> CommandBuilder {
    #[cfg(unix)]
    let mut cmd = {
        let shell = std::env::var("SHELL")
            .ok()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| "/bin/sh".to_owned());
        let mut builder = CommandBuilder::new(&shell);
        if shell.ends_with("bash") || shell.ends_with("zsh") || shell.ends_with("fish") {
            builder.arg("-l");
        }
        builder.env("TERM", "xterm-256color");
        builder
    };

    #[cfg(windows)]
    let mut cmd = {
        let mut builder = CommandBuilder::new_default_prog();
        builder.env("TERM", "xterm-256color");
        builder
    };

    if let Some(dir) = cwd.map(str::trim).filter(|d| !d.is_empty())
        && Path::new(dir).is_dir()
    {
        cmd.cwd(dir);
    }
    cmd
}

fn build_wsl_shell_command(distro: &str, cwd: Option<&str>) -> CommandBuilder {
    let mut cmd = CommandBuilder::new("wsl.exe");
    cmd.args(["-d", distro, "--exec", "sh", "-c"]);
    if let Some(dir) = cwd.map(str::trim).filter(|d| !d.is_empty()) {
        cmd.arg(cwd_shell_command(dir));
    } else {
        cmd.arg("exec \"${SHELL:-/bin/sh}\" -l");
    }
    cmd.env("TERM", "xterm-256color");
    cmd
}

#[derive(Default)]
pub struct TerminalManager {
    sessions: Arc<Mutex<HashMap<String, Arc<TerminalSession>>>>,
}

impl TerminalManager {
    pub async fn open(
        &self,
        target: ResolvedTarget,
        cwd: Option<&str>,
        cols: u32,
        rows: u32,
        on_event: impl Fn(TerminalEvent) + Send + 'static,
    ) -> Result<String> {
        let id = Uuid::new_v4().to_string();
        let cleanup_sessions = self.sessions.clone();
        let cleanup_id = id.clone();
        let host = target.host.alias.clone();
        // The PTY reader runs on a plain OS thread, so the runtime handle must be captured here.
        let runtime = tokio::runtime::Handle::current();
        let done = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let done_flag = done.clone();
        let on_done = move || {
            done_flag.store(true, std::sync::atomic::Ordering::SeqCst);
            runtime.spawn(async move {
                cleanup_sessions.lock().await.remove(&cleanup_id);
            });
        };

        let history = Arc::new(StdMutex::new(String::new()));
        let (broadcaster, _) = broadcast::channel::<TerminalEvent>(256);
        let history_cb = Arc::clone(&history);
        let broadcaster_cb = broadcaster.clone();
        let fanout_event = move |ev: TerminalEvent| {
            if let TerminalEvent::Output { ref data } = ev {
                push_terminal_history(&history_cb, data);
            }
            let _ = broadcaster_cb.send(ev.clone());
            on_event(ev);
        };

        let mut session = match target.transport {
            TargetTransport::Local => {
                let cmd = build_local_shell_command(cwd);
                let host_clone = host.clone();
                tokio::task::spawn_blocking(move || {
                    TerminalSession::open_pty(host_clone, cmd, cols, rows, fanout_event, on_done)
                })
                .await
                .context("Opening local terminal task failed")??
            }
            TargetTransport::Wsl { distro } => {
                let cmd = build_wsl_shell_command(&distro, cwd);
                let host_clone = host.clone();
                tokio::task::spawn_blocking(move || {
                    TerminalSession::open_pty(host_clone, cmd, cols, rows, fanout_event, on_done)
                })
                .await
                .context("Opening WSL terminal task failed")??
            }
            TargetTransport::Ssh(settings) => {
                TerminalSession::open_dedicated_ssh(
                    host, *settings, cwd, cols, rows, fanout_event, on_done,
                )
                .await?
            }
        };
        session.history = history;
        session.broadcaster = broadcaster;

        let mut sessions = self.sessions.lock().await;
        // The shell may already have exited before the session was registered.
        if !done.load(std::sync::atomic::Ordering::SeqCst) {
            sessions.insert(id.clone(), Arc::new(session));
        }
        Ok(id)
    }

    pub async fn write(&self, id: &str, data: &[u8]) -> Result<()> {
        let session = self.get(id).await?;
        session.write(data).await
    }

    pub async fn resize(&self, id: &str, cols: u32, rows: u32) -> Result<()> {
        let session = self.get(id).await?;
        session.resize(cols, rows).await
    }

    /// Attaches an additional subscriber to an active terminal session, returning the
    /// buffered tail (up to 64 KiB) and a live broadcast receiver.
    pub async fn attach(&self, id: &str) -> Result<(String, broadcast::Receiver<TerminalEvent>)> {
        let session = self.get(id).await?;
        let backlog = session
            .history
            .lock()
            .map(|g| g.clone())
            .unwrap_or_default();
        Ok((backlog, session.broadcaster.subscribe()))
    }

    pub async fn list_active(&self) -> Vec<(String, String)> {
        self.sessions
            .lock()
            .await
            .iter()
            .map(|(id, sess)| (id.clone(), sess.host.clone()))
            .collect()
    }

    pub async fn close(&self, id: &str) -> Result<()> {
        let session = self.sessions.lock().await.remove(id);
        if let Some(session) = session {
            session.close().await?;
        }
        Ok(())
    }

    pub async fn close_host(&self, host: &str) {
        let to_close: Vec<Arc<TerminalSession>> = {
            let mut sessions = self.sessions.lock().await;
            let keys: Vec<String> = sessions
                .iter()
                .filter(|(_, session)| session.host == host)
                .map(|(id, _)| id.clone())
                .collect();
            keys.into_iter()
                .filter_map(|id| sessions.remove(&id))
                .collect()
        };
        for session in to_close {
            let _ = session.close().await;
        }
    }

    async fn get(&self, id: &str) -> Result<Arc<TerminalSession>> {
        self.sessions
            .lock()
            .await
            .get(id)
            .cloned()
            .ok_or_else(|| anyhow::anyhow!("Terminal session is closed."))
    }

    pub async fn count(&self) -> usize {
        self.sessions.lock().await.len()
    }
}

pub fn validate_terminal_id(id: &str) -> Result<()> {
    if id.trim().is_empty() {
        bail!("Missing terminal session ID.");
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    #[test]
    fn utf8_decoder_preserves_split_multibyte_sequences() {
        let mut decoder = Utf8StreamDecoder::new();
        let text = "你好，SSH 终端！";
        let bytes = text.as_bytes();
        let mut reconstructed = String::new();
        for chunk in bytes.chunks(1) {
            reconstructed.push_str(&decoder.push(chunk));
        }
        reconstructed.push_str(&decoder.flush());
        assert_eq!(reconstructed, text);
    }

    #[test]
    fn utf8_decoder_replaces_invalid_bytes_without_stalling() {
        let mut decoder = Utf8StreamDecoder::new();
        let out = decoder.push(&[b'a', 0xff, b'b']);
        assert_eq!(out, "a\u{FFFD}b");
        assert!(decoder.flush().is_empty());
    }

    #[cfg(unix)]
    #[tokio::test(flavor = "multi_thread")]
    async fn exited_pty_session_is_removed_from_manager() {
        let manager = TerminalManager::default();
        let target = ResolvedTarget {
            host: crate::ssh::Host {
                alias: "local".into(),
                label: "local".into(),
                kind: crate::ssh::TargetKind::Local,
                hostname: String::new(),
                user: String::new(),
                port: 0,
                wsl_distro: None,
                auth_method: None,
                private_key_path: None,
                has_password: false,
                has_passphrase: false,
            },
            transport: TargetTransport::Local,
        };
        let id = manager.open(target, None, 80, 24, |_| {}).await.unwrap();
        let _ = manager.write(&id, b"exit\n").await;
        for _ in 0..100 {
            if manager.count().await == 0 {
                return;
            }
            tokio::time::sleep(std::time::Duration::from_millis(100)).await;
        }
        panic!("exited PTY session was never cleaned up");
    }

    #[test]
    fn cwd_shell_command_quotes_spaces_and_special_chars() {
        let cmd = cwd_shell_command("/home/dev/my project's dir");
        assert!(cmd.starts_with("cd -- "));
        assert!(cmd.contains("exec \"${SHELL:-/bin/sh}\" -l"));
        assert!(cmd.contains("my project"));
    }

    #[test]
    fn clamp_size_enforces_sane_pty_bounds() {
        assert_eq!(clamp_size(0, 0), (2, 1));
        assert_eq!(clamp_size(80, 24), (80, 24));
        assert_eq!(clamp_size(9999, 9999), (1000, 500));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn local_pty_terminal_runs_command_and_closes_cleanly() {
        let manager = TerminalManager::default();
        let target = ResolvedTarget {
            host: ssh::local_host(),
            transport: TargetTransport::Local,
        };
        let output = Arc::new(StdMutex::new(String::new()));
        let output_cb = output.clone();
        let id = manager
            .open(target, Some("/tmp"), 80, 24, move |event| {
                if let TerminalEvent::Output { data } = event {
                    output_cb.lock().unwrap().push_str(&data);
                }
            })
            .await
            .unwrap();
        assert_eq!(manager.count().await, 1);

        manager.resize(&id, 100, 30).await.unwrap();
        manager
            .write(&id, b"echo AGD_PTY_OK\nexit\n")
            .await
            .unwrap();

        let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
        while tokio::time::Instant::now() < deadline {
            if output.lock().unwrap().contains("AGD_PTY_OK") && manager.count().await == 0 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        assert!(
            output.lock().unwrap().contains("AGD_PTY_OK"),
            "PTY output was: {}",
            output.lock().unwrap()
        );
        let _ = manager.close(&id).await;
    }
}
