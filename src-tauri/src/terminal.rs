use crate::ssh;
use anyhow::{Context, Result, bail};
use russh::{ChannelMsg, ChannelWriteHalf, client};
use serde::Serialize;
use std::{
    collections::HashMap,
    sync::{Arc, Mutex as StdMutex},
    time::Duration,
};
use tokio::{sync::Mutex, task::JoinHandle, time::timeout};
use uuid::Uuid;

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

pub struct TerminalSession {
    host: String,
    writer: ChannelWriteHalf<client::Msg>,
    owned_ssh: Option<Arc<client::Handle<ssh::VerifyHost>>>,
    reader: StdMutex<Option<JoinHandle<()>>>,
}

impl TerminalSession {
    pub async fn open(
        host: String,
        ssh: Arc<client::Handle<ssh::VerifyHost>>,
        owns_ssh: bool,
        cwd: Option<&str>,
        cols: u32,
        rows: u32,
        on_event: impl Fn(TerminalEvent) + Send + 'static,
        on_done: impl FnOnce() + Send + 'static,
    ) -> Result<Self> {
        let (cols, rows) = clamp_size(cols, rows);
        let channel = ssh
            .channel_open_session()
            .await
            .context("Opening SSH terminal channel")?;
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

        let (mut reader_half, writer) = channel.split();
        let owned_ssh = owns_ssh.then_some(ssh);
        let reader_ssh = owned_ssh.clone();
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
            if let Some(ssh) = reader_ssh {
                let _ = ssh
                    .disconnect(russh::Disconnect::ByApplication, "", "en")
                    .await;
            }
        });

        Ok(Self {
            host,
            writer,
            owned_ssh,
            reader: StdMutex::new(Some(reader)),
        })
    }

    pub async fn write(&self, data: &[u8]) -> Result<()> {
        if data.is_empty() {
            return Ok(());
        }
        self.writer
            .data_bytes(data.to_vec())
            .await
            .context("Writing to SSH terminal")
    }

    pub async fn resize(&self, cols: u32, rows: u32) -> Result<()> {
        let (cols, rows) = clamp_size(cols, rows);
        self.writer
            .window_change(cols, rows, 0, 0)
            .await
            .context("Resizing SSH terminal")
    }

    pub async fn close(&self) -> Result<()> {
        if let Some(handle) = self.reader.lock().unwrap().take() {
            handle.abort();
        }
        let _ = self.writer.eof().await;
        let _ = self.writer.close().await;
        if let Some(ssh) = &self.owned_ssh {
            let _ = ssh
                .disconnect(russh::Disconnect::ByApplication, "", "en")
                .await;
        }
        Ok(())
    }
}

impl Drop for TerminalSession {
    fn drop(&mut self) {
        if let Some(handle) = self.reader.lock().unwrap().take() {
            handle.abort();
        }
        if let Some(ssh) = self.owned_ssh.take()
            && let Ok(runtime) = tokio::runtime::Handle::try_current()
        {
            runtime.spawn(async move {
                let _ = ssh
                    .disconnect(russh::Disconnect::ByApplication, "", "en")
                    .await;
            });
        }
    }
}

#[derive(Default)]
pub struct TerminalManager {
    sessions: Arc<Mutex<HashMap<String, Arc<TerminalSession>>>>,
}

impl TerminalManager {
    pub async fn open_with_ssh(
        &self,
        host: String,
        ssh: Arc<client::Handle<ssh::VerifyHost>>,
        owns_ssh: bool,
        cwd: Option<&str>,
        cols: u32,
        rows: u32,
        on_event: impl Fn(TerminalEvent) + Send + 'static,
    ) -> Result<String> {
        let id = Uuid::new_v4().to_string();
        let cleanup_sessions = self.sessions.clone();
        let cleanup_id = id.clone();
        let session = Arc::new(
            TerminalSession::open(host, ssh, owns_ssh, cwd, cols, rows, on_event, move || {
                if let Ok(runtime) = tokio::runtime::Handle::try_current() {
                    runtime.spawn(async move {
                        cleanup_sessions.lock().await.remove(&cleanup_id);
                    });
                }
            })
            .await?,
        );
        self.sessions.lock().await.insert(id.clone(), session);
        Ok(id)
    }

    pub async fn open(
        &self,
        host: String,
        shared_ssh: Option<Arc<client::Handle<ssh::VerifyHost>>>,
        cwd: Option<&str>,
        cols: u32,
        rows: u32,
        on_event: impl Fn(TerminalEvent) + Send + 'static,
    ) -> Result<String> {
        let (ssh, owns_ssh) = match shared_ssh {
            Some(handle) if !handle.is_closed() => (handle, false),
            _ => {
                let settings = ssh::configured_host(&host).await?;
                let handle = Arc::new(
                    timeout(Duration::from_secs(25), ssh::connect(settings))
                        .await
                        .context("Timed out connecting to SSH host")??,
                );
                (handle, true)
            }
        };
        let result = self
            .open_with_ssh(host, ssh.clone(), owns_ssh, cwd, cols, rows, on_event)
            .await;
        if result.is_err() && owns_ssh {
            let _ = ssh
                .disconnect(russh::Disconnect::ByApplication, "", "en")
                .await;
        }
        result
    }

    pub async fn write(&self, id: &str, data: &[u8]) -> Result<()> {
        let session = self.get(id).await?;
        session.write(data).await
    }

    pub async fn resize(&self, id: &str, cols: u32, rows: u32) -> Result<()> {
        let session = self.get(id).await?;
        session.resize(cols, rows).await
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

    #[test]
    fn utf8_decoder_preserves_split_multibyte_sequences() {
        let mut decoder = Utf8StreamDecoder::new();
        let text = "你好，SSH 终端！";
        let bytes = text.as_bytes();
        // Feed 1 byte at a time to stress-test multi-byte boundaries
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
}
