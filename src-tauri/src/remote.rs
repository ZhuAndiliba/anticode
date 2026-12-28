use crate::{
    chat,
    ls::{self, LsManager},
    ssh::{self, DataDirMode, ResolvedTarget, TargetTransport, hidden_command},
};
use anyhow::{Context, Result, bail, ensure};
use reqwest::{Client, Response};
use russh::{ChannelMsg, ChannelWriteHalf, client};
use rustls::{
    DigitallySignedStruct, SignatureScheme,
    client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier},
    crypto::{WebPkiSupportedAlgorithms, verify_tls12_signature, verify_tls13_signature},
    pki_types::{CertificateDer, ServerName, UnixTime, pem::PemObject},
};
use serde::{Deserialize, Serialize};
use serde_json::Value;
#[cfg(windows)]
use std::path::Path;
use std::{
    net::IpAddr,
    process::Stdio,
    sync::{
        Arc, Mutex,
        atomic::{AtomicU32, Ordering},
    },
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
pub const SMOOTH_RESTART_COOLDOWN_MS: u64 = 10 * 60 * 1000;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LsMemoryInfo {
    #[serde(default)]
    pub pid: Option<u32>,
    pub rss_bytes: u64,
    pub host: String,
    pub version: String,
    pub process_name: String,
    pub sampled_at_ms: u64,
}

pub fn can_smooth_restart(
    active_streams: usize,
    last_restart_ms: Option<u64>,
    now_ms: u64,
    force: bool,
) -> Result<(), String> {
    if force {
        return Ok(());
    }
    if active_streams > 0 {
        return Err(format!(
            "当前仍有 {active_streams} 个活跃对话流正在运行，请等待回复完成后再平滑重启（或选择强制重启）。"
        ));
    }
    if let Some(last_ms) = last_restart_ms {
        let elapsed_ms = now_ms.saturating_sub(last_ms);
        if elapsed_ms < SMOOTH_RESTART_COOLDOWN_MS {
            let remaining_secs = (SMOOTH_RESTART_COOLDOWN_MS - elapsed_ms).div_ceil(1000);
            let mins = remaining_secs / 60;
            let secs = remaining_secs % 60;
            let wait_text = if mins > 0 && secs > 0 {
                format!("{mins} 分 {secs} 秒")
            } else if mins > 0 {
                format!("{mins} 分钟")
            } else {
                format!("{secs} 秒")
            };
            return Err(format!(
                "平滑重启处于 10 分钟冷却期内，请在 {wait_text} 后重试（或选择强制重启）。"
            ));
        }
    }
    Ok(())
}

fn default_ls_process_name() -> &'static str {
    #[cfg(windows)]
    {
        "language_server.exe"
    }
    #[cfg(not(windows))]
    {
        "language_server"
    }
}

pub fn parse_proc_status_vm_rss_bytes(status: &str) -> Option<u64> {
    for line in status.lines() {
        let trimmed = line.trim();
        let Some(rest) = trimmed
            .strip_prefix("VmRSS:")
            .or_else(|| trimmed.strip_prefix("vmrss:"))
        else {
            continue;
        };
        let mut parts = rest.split_whitespace();
        let raw_num = parts.next()?.replace(',', "");
        let value = raw_num.parse::<u64>().ok()?;
        let multiplier: u64 = match parts.next().map(str::to_ascii_lowercase).as_deref() {
            None | Some("kb") | Some("kib") | Some("k") => 1024,
            Some("mb") | Some("mib") | Some("m") => 1024 * 1024,
            Some("gb") | Some("gib") | Some("g") => 1024 * 1024 * 1024,
            Some("b") | Some("bytes") => 1,
            Some(_) => 1024,
        };
        return Some(value.saturating_mul(multiplier));
    }
    None
}

pub fn parse_proc_status_name(status: &str) -> Option<String> {
    for line in status.lines() {
        let trimmed = line.trim();
        if let Some(rest) = trimmed.strip_prefix("Name:") {
            let name = rest.trim();
            if !name.is_empty() {
                return Some(name.to_owned());
            }
        }
    }
    None
}

pub fn parse_ps_rss_kb_to_bytes(output: &str) -> Option<u64> {
    for line in output.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let first = trimmed.split_whitespace().next()?;
        if let Ok(kb) = first.parse::<u64>() {
            return Some(kb.saturating_mul(1024));
        }
    }
    None
}

pub fn parse_ps_pid_rss_comm(line: &str) -> Option<(u32, u64, String)> {
    let trimmed = line.trim_start();
    let idx1 = trimmed.find(char::is_whitespace)?;
    let pid = trimmed[..idx1].parse::<u32>().ok()?;
    let rest1 = trimmed[idx1..].trim_start();
    let idx2 = rest1.find(char::is_whitespace)?;
    let rss_kb = rest1[..idx2].parse::<u64>().ok()?;
    let comm_raw = rest1[idx2..].trim();
    if comm_raw.is_empty() {
        return None;
    }
    let comm = comm_raw
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or(comm_raw)
        .trim_matches(['"', '\'']);
    if comm.is_empty() {
        return None;
    }
    Some((pid, rss_kb.saturating_mul(1024), comm.to_owned()))
}

pub fn parse_ps_pid_rss_args(line: &str) -> Option<(u32, u64, &str)> {
    let trimmed = line.trim_start();
    let idx1 = trimmed.find(char::is_whitespace)?;
    let pid = trimmed[..idx1].parse::<u32>().ok()?;
    let rest1 = trimmed[idx1..].trim_start();
    let idx2 = rest1.find(char::is_whitespace)?;
    let rss_kb = rest1[..idx2].parse::<u64>().ok()?;
    let args = rest1[idx2..].trim();
    if args.is_empty() {
        return None;
    }
    Some((pid, rss_kb.saturating_mul(1024), args))
}

fn has_csrf_token(cmdline: &str, csrf: &str) -> bool {
    let csrf = csrf.trim();
    if csrf.is_empty() {
        return false;
    }
    let patterns = [
        format!("--csrf_token={csrf}"),
        format!("--csrf_token {csrf}"),
    ];
    for pat in patterns {
        let mut search = cmdline;
        while let Some(idx) = search.find(&pat) {
            let after = &search[idx + pat.len()..];
            let boundary_ok = match after.bytes().next() {
                None => true,
                Some(b) => b.is_ascii_whitespace() || matches!(b, b'"' | b'\''),
            };
            if boundary_ok {
                return true;
            }
            search = &search[idx + pat.len()..];
        }
    }
    false
}

fn is_wrapper_process_name(name: &str) -> bool {
    let lower = name.trim_matches(['"', '\'']).to_ascii_lowercase();
    matches!(
        lower.as_str(),
        "sh" | "bash"
            | "dash"
            | "zsh"
            | "ash"
            | "ksh"
            | "fish"
            | "python"
            | "python2"
            | "python3"
            | "ps"
            | "grep"
            | "awk"
            | "sed"
            | "env"
            | "timeout"
            | "wsl.exe"
            | "cmd.exe"
            | "powershell.exe"
            | "pwsh"
            | "pwsh.exe"
    ) || lower.starts_with("python3.")
        || lower.starts_with("python2.")
}

fn extract_process_name_from_args(args: &str) -> String {
    let head = args.split(" --").next().unwrap_or(args).trim();
    let candidate = if head.is_empty() {
        args.split_whitespace().next().unwrap_or("language_server")
    } else {
        head
    };
    let trimmed = candidate.trim_matches(['"', '\'']);
    let basename = trimmed.rsplit(['/', '\\']).next().unwrap_or(trimmed).trim();
    if basename.is_empty() {
        "language_server".to_owned()
    } else {
        basename.to_owned()
    }
}

pub fn find_managed_ls_in_ps_output(output: &str, csrf: &str) -> Option<(u32, u64, String)> {
    let csrf = csrf.trim();
    if csrf.is_empty() {
        return None;
    }
    let mut best: Option<(bool, u32, u64, String)> = None;
    for line in output.lines() {
        let Some((pid, rss_bytes, args)) = parse_ps_pid_rss_args(line) else {
            continue;
        };
        if !has_csrf_token(args, csrf) {
            continue;
        }
        let first_tok = args.split_whitespace().next().unwrap_or("");
        let first_base = first_tok.rsplit(['/', '\\']).next().unwrap_or(first_tok);
        if is_wrapper_process_name(first_base) {
            continue;
        }
        let proc_name = extract_process_name_from_args(args);
        if is_wrapper_process_name(&proc_name) {
            continue;
        }
        let is_ls_name = proc_name.to_ascii_lowercase().contains("language_server");
        let replace = match &best {
            None => true,
            Some((prev_ls, prev_pid, prev_rss, _)) => {
                (is_ls_name, rss_bytes, pid) > (*prev_ls, *prev_rss, *prev_pid)
            }
        };
        if replace {
            best = Some((is_ls_name, pid, rss_bytes, proc_name));
        }
    }
    best.map(|(_, pid, rss_bytes, name)| (pid, rss_bytes, name))
}

pub fn parse_windows_cim_memory_line(line: &str) -> Option<(u32, u64, String)> {
    let trimmed = line.trim();
    if trimmed.is_empty() {
        return None;
    }
    let mut parts = trimmed.split('\t');
    let pid = parts.next()?.trim().parse::<u32>().ok()?;
    let rss_bytes = parts.next()?.trim().parse::<u64>().ok()?;
    let name = parts
        .next()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("language_server.exe")
        .to_owned();
    Some((pid, rss_bytes, name))
}

fn parse_csv_fields(line: &str) -> Vec<String> {
    let mut fields = Vec::new();
    let mut current = String::new();
    let mut chars = line.trim().chars().peekable();
    let mut in_quotes = false;
    while let Some(ch) = chars.next() {
        if in_quotes {
            if ch == '"' {
                if chars.peek() == Some(&'"') {
                    chars.next();
                    current.push('"');
                } else {
                    in_quotes = false;
                }
            } else {
                current.push(ch);
            }
        } else {
            match ch {
                '"' => in_quotes = true,
                ',' => {
                    fields.push(std::mem::take(&mut current));
                }
                _ => current.push(ch),
            }
        }
    }
    fields.push(current);
    fields
}

fn parse_tasklist_mem_bytes(raw: &str) -> Option<u64> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let mut digits = String::new();
    let mut unit = String::new();
    let mut seen_digit = false;
    let mut in_unit = false;
    for ch in trimmed.chars() {
        if !in_unit && ch.is_ascii_digit() {
            digits.push(ch);
            seen_digit = true;
        } else if !in_unit && matches!(ch, ',' | '.' | '_' | ' ' | '\u{a0}' | '\u{202f}') {
            continue;
        } else if seen_digit {
            in_unit = true;
            if !ch.is_whitespace() {
                unit.push(ch);
            }
        } else {
            return None;
        }
    }
    if digits.is_empty() {
        return None;
    }
    let value = digits.parse::<u64>().ok()?;
    let lower_unit = unit.to_lowercase();
    let multiplier: u64 = match lower_unit.as_str() {
        "" | "k" | "kb" | "kib" | "ko" | "кб" => 1024,
        "m" | "mb" | "mib" | "mo" | "мб" => 1024 * 1024,
        "g" | "gb" | "gib" | "go" | "гб" => 1024 * 1024 * 1024,
        "b" | "bytes" | "o" => 1,
        _ => 1024,
    };
    Some(value.saturating_mul(multiplier))
}

pub fn parse_windows_tasklist_csv_line(line: &str) -> Option<(u32, u64, String)> {
    let trimmed = line.trim();
    if trimmed.is_empty() || !trimmed.starts_with('"') {
        return None;
    }
    let fields = parse_csv_fields(trimmed);
    if fields.len() < 5 {
        return None;
    }
    let name = fields[0].trim();
    if name.is_empty() {
        return None;
    }
    let pid = fields[1].trim().parse::<u32>().ok()?;
    let rss_bytes = parse_tasklist_mem_bytes(&fields[4])?;
    Some((pid, rss_bytes, name.to_owned()))
}

async fn query_local_ls_memory(pid: u32) -> Option<(u32, u64, String)> {
    #[cfg(target_os = "linux")]
    {
        let proc_sample = tokio::task::spawn_blocking(move || -> Option<(u32, u64, String)> {
            let status = std::fs::read_to_string(format!("/proc/{pid}/status")).ok()?;
            let rss_bytes = parse_proc_status_vm_rss_bytes(&status)?;
            let name =
                parse_proc_status_name(&status).unwrap_or_else(|| "language_server".to_owned());
            Some((pid, rss_bytes, name))
        })
        .await
        .ok()
        .flatten();
        if proc_sample.is_some() {
            return proc_sample;
        }
        let pid_str = pid.to_string();
        if let Ok(Ok(out)) = timeout(
            Duration::from_secs(3),
            hidden_command("ps")
                .args(["-o", "pid=,rss=,comm=", "-p", &pid_str])
                .kill_on_drop(true)
                .output(),
        )
        .await
        {
            let stdout = String::from_utf8_lossy(&out.stdout);
            for line in stdout.lines() {
                if let Some((found_pid, rss_bytes, name)) = parse_ps_pid_rss_comm(line)
                    && found_pid == pid
                {
                    return Some((found_pid, rss_bytes, name));
                }
            }
        }
        None
    }

    #[cfg(target_os = "macos")]
    {
        let pid_str = pid.to_string();
        if let Ok(Ok(out)) = timeout(
            Duration::from_secs(3),
            hidden_command("ps")
                .args(["-o", "pid=,rss=,comm=", "-p", &pid_str])
                .kill_on_drop(true)
                .output(),
        )
        .await
        {
            let stdout = String::from_utf8_lossy(&out.stdout);
            for line in stdout.lines() {
                if let Some((found_pid, rss_bytes, name)) = parse_ps_pid_rss_comm(line)
                    && found_pid == pid
                {
                    return Some((found_pid, rss_bytes, name));
                }
            }
        }
        if let Ok(Ok(out)) = timeout(
            Duration::from_secs(3),
            hidden_command("ps")
                .args(["-o", "rss=", "-p", &pid_str])
                .kill_on_drop(true)
                .output(),
        )
        .await
        {
            let stdout = String::from_utf8_lossy(&out.stdout);
            if let Some(rss_bytes) = parse_ps_rss_kb_to_bytes(&stdout) {
                return Some((pid, rss_bytes, "language_server".to_owned()));
            }
        }
        None
    }

    #[cfg(windows)]
    {
        if let Ok(Ok(out)) = timeout(
            Duration::from_secs(4),
            hidden_command("powershell.exe")
                .args([
                    "-NoProfile",
                    "-NonInteractive",
                    "-Command",
                    &format!(
                        "Get-CimInstance Win32_Process -Filter \"ProcessId = {pid}\" | ForEach-Object {{ \"$($_.ProcessId)`t$($_.WorkingSetSize)`t$($_.Name)\" }}"
                    ),
                ])
                .kill_on_drop(true)
                .output(),
        )
        .await
        {
            let stdout = String::from_utf8_lossy(&out.stdout);
            for line in stdout.lines() {
                if let Some((found_pid, rss_bytes, name)) = parse_windows_cim_memory_line(line)
                    && found_pid == pid
                {
                    return Some((found_pid, rss_bytes, name));
                }
            }
        }
        if let Ok(Ok(out)) = timeout(
            Duration::from_secs(3),
            hidden_command("tasklist")
                .args(["/FI", &format!("PID eq {pid}"), "/FO", "CSV", "/NH"])
                .kill_on_drop(true)
                .output(),
        )
        .await
        {
            let stdout = String::from_utf8_lossy(&out.stdout);
            for line in stdout.lines() {
                if let Some((found_pid, rss_bytes, name)) = parse_windows_tasklist_csv_line(line)
                    && found_pid == pid
                {
                    return Some((found_pid, rss_bytes, name));
                }
            }
        }
        None
    }
}

async fn query_wsl_ls_memory(
    distro: &str,
    cached_pid: Option<u32>,
    csrf: &str,
) -> Option<(u32, u64, String)> {
    if let Some(pid) = cached_pid {
        let pid_str = pid.to_string();
        if let Ok(Ok(out)) = timeout(
            Duration::from_secs(4),
            hidden_command("wsl.exe")
                .args([
                    "-d",
                    distro,
                    "--exec",
                    "sh",
                    "-c",
                    r#"ps -ww -o pid=,rss=,args= -p "$1" 2>/dev/null || ps -o pid=,rss=,args= -p "$1" 2>/dev/null || true"#,
                    "antigravity-mem",
                    &pid_str,
                ])
                .kill_on_drop(true)
                .output(),
        )
        .await
        {
            let stdout = String::from_utf8_lossy(&out.stdout);
            if let Some(sample) = find_managed_ls_in_ps_output(&stdout, csrf) {
                return Some(sample);
            }
        }
    }

    let out = timeout(
        Duration::from_secs(4),
        hidden_command("wsl.exe")
            .args([
                "-d",
                distro,
                "--exec",
                "sh",
                "-c",
                "ps -eww -o pid=,rss=,args= 2>/dev/null || ps -eo pid=,rss=,args= 2>/dev/null || true",
            ])
            .kill_on_drop(true)
            .output(),
    )
    .await
    .ok()?
    .ok()?;
    let stdout = String::from_utf8_lossy(&out.stdout);
    find_managed_ls_in_ps_output(&stdout, csrf)
}

async fn query_ssh_ls_memory(
    ssh: &client::Handle<ssh::VerifyHost>,
    cached_pid: Option<u32>,
    csrf: &str,
) -> Option<(u32, u64, String)> {
    if let Some(pid) = cached_pid
        && let Ok(Ok((_, stdout, _))) = timeout(
            Duration::from_secs(5),
            ssh::exec_output(
                ssh,
                &format!(
                    "ps -ww -o pid=,rss=,args= -p {pid} 2>/dev/null || ps -o pid=,rss=,args= -p {pid} 2>/dev/null || true"
                ),
            ),
        )
        .await
        && let Some(sample) = find_managed_ls_in_ps_output(&stdout, csrf)
    {
        return Some(sample);
    }

    let (_, stdout, _) = timeout(
        Duration::from_secs(5),
        ssh::exec_output(
            ssh,
            "ps -eww -o pid=,rss=,args= 2>/dev/null || ps -eo pid=,rss=,args= 2>/dev/null || true",
        ),
    )
    .await
    .ok()?
    .ok()?;
    find_managed_ls_in_ps_output(&stdout, csrf)
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OfficialConflict {
    pub host: String,
    pub process: String,
    pub reason: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub app_data_dir: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pid: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub command_preview: Option<String>,
    #[serde(default)]
    pub can_stop_process: bool,
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct DetectedConflict {
    process: String,
    pid: Option<u32>,
    command_preview: Option<String>,
    can_stop_process: bool,
}

pub fn extract_official_conflict_error(err: &anyhow::Error) -> Option<String> {
    let text = format!("{err:#}");
    let idx = text.find(OFFICIAL_CONFLICT_PREFIX)?;
    Some(text[idx..].to_owned())
}

fn official_client_display_name(app_data_dir: &str) -> &'static str {
    if app_data_dir == ssh::OFFICIAL_INSIDERS_DATA_DIR {
        "官方 Antigravity Insiders"
    } else {
        "官方 Antigravity"
    }
}

fn official_conflict_error(
    host: &str,
    app_data_dir: &str,
    detected: &DetectedConflict,
) -> anyhow::Error {
    let client_name = official_client_display_name(app_data_dir);
    let payload = OfficialConflict {
        host: host.to_owned(),
        process: detected.process.clone(),
        reason: format!(
            "检测到{client_name}（{}）正在运行并占用数据目录 {app_data_dir}，为防止历史记录与状态库并发写入冲突，已暂停共享模式连接。可关闭官方客户端后重试，或使用隔离目录启动。",
            detected.process
        ),
        app_data_dir: Some(app_data_dir.to_owned()),
        pid: detected.pid,
        command_preview: detected.command_preview.clone(),
        can_stop_process: detected.can_stop_process,
    };
    let encoded = serde_json::to_string(&payload).unwrap_or_else(|_| "{}".to_owned());
    anyhow::anyhow!("{OFFICIAL_CONFLICT_PREFIX}{encoded}")
}

fn sanitize_cmdline_preview(cmdline: &str) -> String {
    let mut parts = Vec::new();
    let mut redact_next = false;
    for tok in cmdline.split_whitespace() {
        if redact_next {
            parts.push("***".to_owned());
            redact_next = false;
            continue;
        }
        let lower = tok.to_ascii_lowercase();
        if lower == "--csrf_token" {
            parts.push(tok.to_owned());
            redact_next = true;
        } else if lower.starts_with("--csrf_token=") {
            parts.push("--csrf_token=***".to_owned());
        } else {
            parts.push(tok.to_owned());
        }
    }
    let joined = parts.join(" ");
    let mut preview: String = joined.chars().take(140).collect();
    if joined.chars().count() > 140 {
        preview.push('…');
    }
    preview
}

fn has_app_data_dir(lower: &str, name: &str) -> bool {
    let patterns = [
        format!("app_data_dir={name}"),
        format!("app_data_dir {name}"),
        format!("app_data_dir=\"{name}\""),
        format!("app_data_dir \"{name}\""),
    ];
    for pat in patterns {
        let mut search = lower;
        while let Some(idx) = search.find(&pat) {
            let after = &search[idx + pat.len()..];
            let boundary_ok = match after.bytes().next() {
                None => true,
                Some(b) => b.is_ascii_whitespace() || matches!(b, b'"' | b'\''),
            };
            if boundary_ok {
                return true;
            }
            search = &search[idx + pat.len()..];
        }
    }
    false
}

pub fn is_conflicting_ls_cmdline(cmdline: &str, own_csrf: Option<&str>) -> bool {
    is_conflicting_ls_cmdline_for_dir(cmdline, ssh::OFFICIAL_DATA_DIR, own_csrf)
}

pub fn is_conflicting_ls_cmdline_for_dir(
    cmdline: &str,
    target_app_data_dir: &str,
    own_csrf: Option<&str>,
) -> bool {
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
    if !lower.contains("language_server") {
        return false;
    }
    let target = target_app_data_dir.trim().to_ascii_lowercase();
    let target = if target.is_empty() {
        ssh::OFFICIAL_DATA_DIR
    } else {
        target.as_str()
    };
    if has_app_data_dir(&lower, target) {
        return true;
    }
    if lower.contains("app_data_dir") {
        return false;
    }
    if target == ssh::OFFICIAL_INSIDERS_DATA_DIR {
        return lower.contains(".antigravity-insiders-server")
            || lower.contains(".antigravity-insiders-hub-server")
            || lower.contains(".antigravity-insiders-ide-server")
            || lower.contains(r"\antigravity insiders\resources\bin\language_server")
            || lower.contains(r"\antigravity - insiders\resources\bin\language_server")
            || lower.contains("/antigravity insiders/resources/bin/language_server")
            || lower.contains("/antigravity - insiders/resources/bin/language_server")
            || lower.contains("antigravity insiders.app/contents/resources/bin/language_server")
            || lower.contains("antigravity - insiders.app/contents/resources/bin/language_server");
    }
    if target == ssh::OFFICIAL_DATA_DIR {
        return lower.contains(".antigravity-server")
            || lower.contains(".antigravity-hub-server")
            || lower.contains(".antigravity-ide-server")
            || lower.contains(r"\antigravity\resources\bin\language_server")
            || lower.contains("/antigravity/resources/bin/language_server")
            || lower.contains("antigravity.app/contents/resources/bin/language_server");
    }
    false
}

fn parse_ps_pid_and_cmdline(line: &str) -> Option<(u32, &str)> {
    let trimmed = line.trim_start();
    let idx = trimmed.find(char::is_whitespace)?;
    let pid = trimmed[..idx].parse::<u32>().ok()?;
    let cmdline = trimmed[idx..].trim();
    (!cmdline.is_empty()).then_some((pid, cmdline))
}

#[cfg_attr(not(windows), allow(dead_code))]
fn parse_windows_cim_pid_and_cmdline(line: &str) -> Option<(u32, &str)> {
    let (pid_str, cmdline) = line.split_once('\t')?;
    let pid = pid_str.trim().parse::<u32>().ok()?;
    let cmdline = cmdline.trim();
    (!cmdline.is_empty()).then_some((pid, cmdline))
}

async fn detect_official_conflict_local(
    target_app_data_dir: &str,
    own_csrf: Option<&str>,
    fast_runtime_only: bool,
) -> Option<DetectedConflict> {
    #[cfg(windows)]
    {
        let image_names: &[&str] = if target_app_data_dir == ssh::OFFICIAL_INSIDERS_DATA_DIR {
            &["Antigravity Insiders.exe", "Antigravity - Insiders.exe"]
        } else {
            &["Antigravity.exe"]
        };
        for image_name in image_names {
            let filter = format!("IMAGENAME eq {image_name}");
            if let Ok(Ok(out)) = timeout(
                Duration::from_secs(2),
                hidden_command("tasklist")
                    .args(["/FI", &filter, "/FO", "CSV", "/NH"])
                    .kill_on_drop(true)
                    .output(),
            )
            .await
            {
                let stdout = String::from_utf8_lossy(&out.stdout);
                if stdout
                    .to_ascii_lowercase()
                    .contains(&image_name.to_ascii_lowercase())
                {
                    return Some(DetectedConflict {
                        process: (*image_name).to_owned(),
                        pid: None,
                        command_preview: None,
                        can_stop_process: false,
                    });
                }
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
                    "Get-CimInstance Win32_Process -Filter \"Name LIKE 'language_server%'\" | ForEach-Object { \"$($_.ProcessId)`t$($_.CommandLine)\" }",
                ])
                .kill_on_drop(true)
                .output(),
        )
        .await
        {
            let stdout = String::from_utf8_lossy(&out.stdout);
            for line in stdout.lines() {
                if let Some((pid, cmdline)) = parse_windows_cim_pid_and_cmdline(line)
                    && is_conflicting_ls_cmdline_for_dir(cmdline, target_app_data_dir, own_csrf)
                {
                    return Some(DetectedConflict {
                        process: "language_server.exe".to_owned(),
                        pid: Some(pid),
                        command_preview: Some(sanitize_cmdline_preview(cmdline)),
                        can_stop_process: true,
                    });
                }
            }
        }
        None
    }

    #[cfg(target_os = "linux")]
    {
        let _ = fast_runtime_only;
        let own_csrf = own_csrf.map(str::to_owned);
        let target_dir = target_app_data_dir.to_owned();
        tokio::task::spawn_blocking(move || -> Option<DetectedConflict> {
            let entries = std::fs::read_dir("/proc").ok()?;
            for entry in entries.flatten() {
                let name = entry.file_name();
                let Some(name_str) = name.to_str() else {
                    continue;
                };
                let Ok(pid) = name_str.parse::<u32>() else {
                    continue;
                };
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
                if is_conflicting_ls_cmdline_for_dir(&cmdline, &target_dir, own_csrf.as_deref()) {
                    return Some(DetectedConflict {
                        process: "language_server".to_owned(),
                        pid: Some(pid),
                        command_preview: Some(sanitize_cmdline_preview(&cmdline)),
                        can_stop_process: true,
                    });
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
                .args(["-eo", "pid=,args="])
                .kill_on_drop(true)
                .output(),
        )
        .await
        {
            let stdout = String::from_utf8_lossy(&out.stdout);
            for line in stdout.lines() {
                if let Some((pid, cmdline)) = parse_ps_pid_and_cmdline(line)
                    && is_conflicting_ls_cmdline_for_dir(cmdline, target_app_data_dir, own_csrf)
                {
                    return Some(DetectedConflict {
                        process: "language_server".to_owned(),
                        pid: Some(pid),
                        command_preview: Some(sanitize_cmdline_preview(cmdline)),
                        can_stop_process: true,
                    });
                }
            }
        }
        None
    }
}

async fn detect_official_conflict_wsl(
    distro: &str,
    target_app_data_dir: &str,
    own_csrf: Option<&str>,
) -> Option<DetectedConflict> {
    let out = timeout(
        Duration::from_secs(4),
        hidden_command("wsl.exe")
            .args([
                "-d",
                distro,
                "--exec",
                "sh",
                "-c",
                "ps -eo pid=,args= 2>/dev/null || true",
            ])
            .kill_on_drop(true)
            .output(),
    )
    .await
    .ok()?
    .ok()?;
    let stdout = String::from_utf8_lossy(&out.stdout);
    for line in stdout.lines() {
        if let Some((pid, cmdline)) = parse_ps_pid_and_cmdline(line)
            && is_conflicting_ls_cmdline_for_dir(cmdline, target_app_data_dir, own_csrf)
        {
            return Some(DetectedConflict {
                process: "language_server (WSL)".to_owned(),
                pid: Some(pid),
                command_preview: Some(sanitize_cmdline_preview(cmdline)),
                can_stop_process: true,
            });
        }
    }
    None
}

async fn detect_official_conflict_ssh(
    ssh: &client::Handle<ssh::VerifyHost>,
    target_app_data_dir: &str,
    own_csrf: Option<&str>,
) -> Option<DetectedConflict> {
    let (_, stdout, _) = timeout(
        Duration::from_secs(5),
        ssh::exec_output(ssh, "ps -eo pid=,args= 2>/dev/null || true"),
    )
    .await
    .ok()?
    .ok()?;
    for line in stdout.lines() {
        if let Some((pid, cmdline)) = parse_ps_pid_and_cmdline(line)
            && is_conflicting_ls_cmdline_for_dir(cmdline, target_app_data_dir, own_csrf)
        {
            return Some(DetectedConflict {
                process: "language_server (SSH)".to_owned(),
                pid: Some(pid),
                command_preview: Some(sanitize_cmdline_preview(cmdline)),
                can_stop_process: true,
            });
        }
    }
    None
}

pub async fn stop_official_conflict(
    target: &ResolvedTarget,
    pid: u32,
    target_app_data_dir: &str,
) -> Result<()> {
    if pid == 0 {
        bail!("Invalid process ID.");
    }
    match &target.transport {
        TargetTransport::Local => {
            if pid == std::process::id() {
                bail!("Refusing to stop the desktop application process.");
            }
            #[cfg(windows)]
            {
                let inspect = timeout(
                    Duration::from_secs(4),
                    hidden_command("powershell.exe")
                        .args([
                            "-NoProfile",
                            "-NonInteractive",
                            "-Command",
                            &format!(
                                "Get-CimInstance Win32_Process -Filter \"ProcessId = {pid}\" | ForEach-Object {{ \"$($_.Name)`t$($_.CommandLine)\" }}"
                            ),
                        ])
                        .kill_on_drop(true)
                        .output(),
                )
                .await
                .context("Timed out inspecting Windows process")??;
                let line = String::from_utf8_lossy(&inspect.stdout).trim().to_owned();
                if line.is_empty() {
                    return Ok(());
                }
                let Some((name, cmdline)) = line.split_once('\t') else {
                    bail!("Could not verify target Windows process {pid}.");
                };
                if !name.to_ascii_lowercase().starts_with("language_server")
                    || !is_conflicting_ls_cmdline_for_dir(cmdline, target_app_data_dir, None)
                {
                    bail!("Process {pid} is no longer a conflicting official language_server.");
                }
                let _ = timeout(
                    Duration::from_secs(4),
                    hidden_command("powershell.exe")
                        .args([
                            "-NoProfile",
                            "-NonInteractive",
                            "-Command",
                            &format!("Stop-Process -Id {pid} -ErrorAction SilentlyContinue"),
                        ])
                        .kill_on_drop(true)
                        .output(),
                )
                .await;
                for _ in 0..10 {
                    tokio::time::sleep(Duration::from_millis(250)).await;
                    let alive = timeout(
                        Duration::from_secs(2),
                        hidden_command("tasklist")
                            .args(["/FI", &format!("PID eq {pid}"), "/FO", "CSV", "/NH"])
                            .kill_on_drop(true)
                            .output(),
                    )
                    .await
                    .ok()
                    .and_then(Result::ok)
                    .is_some_and(|out| {
                        String::from_utf8_lossy(&out.stdout).contains(&format!("\"{pid}\""))
                    });
                    if !alive {
                        return Ok(());
                    }
                }
                bail!("Process {pid} did not exit within timeout. Please close it manually.");
            }
            #[cfg(unix)]
            {
                let cmdline = {
                    #[cfg(target_os = "linux")]
                    {
                        match std::fs::read(format!("/proc/{pid}/cmdline")) {
                            Ok(bytes) => bytes
                                .split(|&b| b == 0)
                                .filter(|s| !s.is_empty())
                                .map(|s| String::from_utf8_lossy(s))
                                .collect::<Vec<_>>()
                                .join(" "),
                            Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(()),
                            Err(err) => return Err(err.into()),
                        }
                    }
                    #[cfg(target_os = "macos")]
                    {
                        let out = timeout(
                            Duration::from_secs(3),
                            hidden_command("ps")
                                .args(["-p", &pid.to_string(), "-o", "args="])
                                .kill_on_drop(true)
                                .output(),
                        )
                        .await
                        .context("Timed out inspecting local process")??;
                        let text = String::from_utf8_lossy(&out.stdout).trim().to_owned();
                        if text.is_empty() {
                            return Ok(());
                        }
                        text
                    }
                };
                if !is_conflicting_ls_cmdline_for_dir(&cmdline, target_app_data_dir, None) {
                    bail!("Process {pid} is no longer a conflicting official language_server.");
                }
                let _ = timeout(
                    Duration::from_secs(3),
                    hidden_command("kill")
                        .args(["-TERM", &pid.to_string()])
                        .kill_on_drop(true)
                        .output(),
                )
                .await;
                for _ in 0..10 {
                    tokio::time::sleep(Duration::from_millis(250)).await;
                    let alive = hidden_command("kill")
                        .args(["-0", &pid.to_string()])
                        .kill_on_drop(true)
                        .status()
                        .await
                        .is_ok_and(|s| s.success());
                    if !alive {
                        return Ok(());
                    }
                }
                bail!("Process {pid} did not exit within timeout.");
            }
        }
        TargetTransport::Wsl { distro } => {
            let pid_str = pid.to_string();
            let inspect = timeout(
                Duration::from_secs(4),
                hidden_command("wsl.exe")
                    .args([
                        "-d",
                        distro,
                        "--exec",
                        "sh",
                        "-c",
                        r#"ps -p "$1" -o args= 2>/dev/null || true"#,
                        "antigravity-stop",
                        &pid_str,
                    ])
                    .kill_on_drop(true)
                    .output(),
            )
            .await
            .context("Timed out inspecting WSL process")??;
            let cmdline = String::from_utf8_lossy(&inspect.stdout).trim().to_owned();
            if cmdline.is_empty() {
                return Ok(());
            }
            if !is_conflicting_ls_cmdline_for_dir(&cmdline, target_app_data_dir, None) {
                bail!("WSL process {pid} is no longer a conflicting official language_server.");
            }
            let _ = timeout(
                Duration::from_secs(4),
                hidden_command("wsl.exe")
                    .args([
                        "-d",
                        distro,
                        "--exec",
                        "sh",
                        "-c",
                        r#"kill -TERM "$1" 2>/dev/null || true"#,
                        "antigravity-stop",
                        &pid_str,
                    ])
                    .kill_on_drop(true)
                    .output(),
            )
            .await;
            for _ in 0..10 {
                tokio::time::sleep(Duration::from_millis(250)).await;
                let check = timeout(
                    Duration::from_secs(3),
                    hidden_command("wsl.exe")
                        .args([
                            "-d",
                            distro,
                            "--exec",
                            "sh",
                            "-c",
                            r#"kill -0 "$1" 2>/dev/null"#,
                            "antigravity-stop",
                            &pid_str,
                        ])
                        .kill_on_drop(true)
                        .status(),
                )
                .await
                .ok()
                .and_then(Result::ok)
                .is_some_and(|s| s.success());
                if !check {
                    return Ok(());
                }
            }
            bail!("WSL process {pid} did not exit within timeout.");
        }
        TargetTransport::Ssh(settings) => {
            let (_, stdout, _) = ssh::exec_output_pooled(
                settings,
                &format!("ps -p {pid} -o args= 2>/dev/null || true"),
                Duration::from_secs(5),
            )
            .await
            .context("Timed out inspecting remote process")?;
            let cmdline = stdout.trim();
            if cmdline.is_empty() {
                return Ok(());
            }
            if !is_conflicting_ls_cmdline_for_dir(cmdline, target_app_data_dir, None) {
                bail!(
                    "Remote process {pid} is no longer a conflicting official language_server."
                );
            }
            let _ = ssh::exec_output_pooled(
                settings,
                &format!("kill -TERM {pid} 2>/dev/null || true"),
                Duration::from_secs(5),
            )
            .await;
            for _ in 0..10 {
                tokio::time::sleep(Duration::from_millis(250)).await;
                let alive = ssh::exec_output_pooled(
                    settings,
                    &format!("kill -0 {pid} 2>/dev/null"),
                    Duration::from_secs(3),
                )
                .await
                .ok()
                .is_some_and(|(code, _, _)| code == 0);
                if !alive {
                    return Ok(());
                }
            }
            bail!("Remote process {pid} did not exit within timeout.");
        }
    }
}

fn extract_disk_conversation_id(file_name: &str) -> Option<&str> {
    let stem = file_name
        .strip_suffix(".db")
        .or_else(|| file_name.strip_suffix(".pb"))?;
    chat::validate_cascade_id(stem).ok()
}

fn parse_disk_conversation_ids(lines: &str, limit: usize) -> Vec<String> {
    let mut ids = Vec::new();
    for raw in lines.lines() {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            continue;
        }
        let file_name = trimmed.rsplit(['/', '\\']).next().unwrap_or(trimmed);
        let candidate = extract_disk_conversation_id(file_name).or_else(|| {
            Uuid::parse_str(file_name)
                .ok()
                .and_then(|_| chat::validate_cascade_id(file_name).ok())
        });
        let Some(valid) = candidate else {
            continue;
        };
        if !ids.iter().any(|existing: &String| existing == valid) {
            ids.push(valid.to_owned());
            if ids.len() >= limit {
                break;
            }
        }
    }
    ids
}

pub fn ide_version_for_launch(version: &str) -> &str {
    let trimmed = version.trim();
    if !trimmed.is_empty()
        && trimmed.bytes().next().is_some_and(|b| b.is_ascii_digit())
        && trimmed.contains('.')
        && trimmed.bytes().all(|b| b.is_ascii_digit() || b == b'.')
    {
        trimmed
    } else {
        latest_version()
    }
}

pub fn latest_version() -> &'static str {
    ls::latest_verified_version()
}

fn normalize_unix_script(script: &str) -> String {
    script.replace("\r\n", "\n").replace('\r', "\n")
}

fn install_script() -> String {
    normalize_unix_script(include_str!("install.sh"))
}

fn supervise_script() -> String {
    normalize_unix_script(include_str!("supervise.py"))
}

fn setup_args(
    action: &str,
    version: &str,
    csrf: &str,
    custom_path: &str,
    app_data_dir: &str,
    proxy_via_stdin: bool,
) -> Vec<String> {
    let mut command = vec![
        "sh".to_owned(),
        "-c".to_owned(),
        install_script(),
        "antigravity-desktop".to_owned(),
        supervise_script(),
        csrf.to_owned(),
        action.to_owned(),
        version.to_owned(),
        latest_version().to_owned(),
        custom_path.to_owned(),
        app_data_dir.to_owned(),
        if proxy_via_stdin {
            "1".to_owned()
        } else {
            "0".to_owned()
        },
    ];
    for &(ver, build, checksum, _) in ls::VERIFIED_RELEASES {
        command.extend([
            ver.to_owned(),
            ls::linux_download_url(ver, build),
            checksum.to_owned(),
            ls::linux_arm64_download_url(ver, build),
            ls::linux_arm64_verified_sha256(ver)
                .unwrap_or_default()
                .to_owned(),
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
    proxy_via_stdin: bool,
) -> String {
    shell_words::join(setup_args(
        action,
        version,
        csrf,
        custom_path,
        app_data_dir,
        proxy_via_stdin,
    ))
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
        pinned: ssh::PinnedSshHandle,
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
            RemoteStdin::Ssh(writer) => writer.data_bytes(bytes).await.map_err(anyhow::Error::from),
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
    ls_proxy: ssh::LsProxyConfig,
    managed_pid: AtomicU32,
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
            RemoteTransport::Ssh { pinned, forward, .. } => {
                forward.abort();
                pinned.schedule_close_and_evict();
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

fn oauth_stdin_input<'a>(oauth: &str, callback: &'a str) -> Result<&'a str> {
    let oauth = Url::parse(oauth)?;
    let query = |url: &Url, key: &str| {
        url.query_pairs()
            .find(|(k, _)| k == key)
            .map(|(_, v)| v.into_owned())
    };
    let expected =
        Url::parse(&query(&oauth, "redirect_uri").context("Missing OAuth redirect URI")?)?;
    if expected.as_str() == "https://antigravity.google/oauth-callback" {
        ensure!(
            !callback.is_empty()
                && callback
                    .bytes()
                    .all(|ch| ch.is_ascii_alphanumeric() || b"-._~/".contains(&ch)),
            "Paste only the authorization code shown on the Antigravity sign-in page."
        );
        return Ok(callback);
    }
    let input = callback;
    let callback = Url::parse(input)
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
    Ok(input)
}

fn parse_pem_certificate(bytes: &[u8]) -> Result<CertificateDer<'static>> {
    CertificateDer::from_pem_slice(bytes).context("Cannot read the language server TLS certificate")
}

async fn read_certificate_ssh(
    ssh: &client::Handle<ssh::VerifyHost>,
    port: u16,
) -> Result<CertificateDer<'static>> {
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
    parse_pem_certificate(&bytes)
}

#[derive(Debug)]
struct PinnedLsCertificate {
    leaf: CertificateDer<'static>,
    algorithms: WebPkiSupportedAlgorithms,
}

impl ServerCertVerifier for PinnedLsCertificate {
    fn verify_server_cert(
        &self,
        end_entity: &CertificateDer<'_>,
        _intermediates: &[CertificateDer<'_>],
        _server_name: &ServerName<'_>,
        _ocsp_response: &[u8],
        _now: UnixTime,
    ) -> std::result::Result<ServerCertVerified, rustls::Error> {
        if end_entity.as_ref() != self.leaf.as_ref() {
            return Err(rustls::Error::InvalidCertificate(
                rustls::CertificateError::ApplicationVerificationFailure,
            ));
        }
        Ok(ServerCertVerified::assertion())
    }

    fn verify_tls12_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> std::result::Result<HandshakeSignatureValid, rustls::Error> {
        verify_tls12_signature(message, cert, dss, &self.algorithms)
    }

    fn verify_tls13_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> std::result::Result<HandshakeSignatureValid, rustls::Error> {
        verify_tls13_signature(message, cert, dss, &self.algorithms)
    }

    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.algorithms.supported_schemes()
    }
}

fn ls_http_client(leaf: CertificateDer<'static>) -> Result<Client> {
    #[allow(deprecated)]
    let provider = rustls::crypto::ring::default_provider();
    let verifier = PinnedLsCertificate {
        leaf,
        algorithms: provider.signature_verification_algorithms,
    };
    let tls = rustls::ClientConfig::builder_with_provider(Arc::new(provider))
        .with_safe_default_protocol_versions()
        .context("Configuring language server TLS")?
        .dangerous()
        .with_custom_certificate_verifier(Arc::new(verifier))
        .with_no_client_auth();
    Ok(Client::builder()
        .use_preconfigured_tls(tls)
        .https_only(true)
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(Duration::from_secs(5))
        .pool_max_idle_per_host(8)
        .pool_idle_timeout(Duration::from_secs(30))
        .build()?)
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

async fn read_certificate_local_tls(port: u16) -> Result<CertificateDer<'static>> {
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
    Ok(CertificateDer::from(der))
}

#[cfg(unix)]
async fn read_certificate_local_openssl(port: u16) -> Result<CertificateDer<'static>> {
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
    parse_pem_certificate(&output.stdout)
}

async fn read_certificate_wsl(distro: &str, port: u16) -> Result<CertificateDer<'static>> {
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
        && let Ok(cert) = parse_pem_certificate(&output.stdout)
    {
        return Ok(cert);
    }
    read_certificate_local_tls(port).await
}

async fn read_certificate_local(port: u16) -> Result<CertificateDer<'static>> {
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

fn pick_local_https_port() -> Result<u16> {
    for _ in 0..16 {
        let primary = std::net::TcpListener::bind(("127.0.0.1", 0))
            .context("Allocating loopback port for local language server")?;
        let port = primary.local_addr()?.port();
        if port == u16::MAX {
            continue;
        }
        // Older LS versions (2.40.x) also bind `port + 1` as a fixed HTTP port when given a fixed HTTPS port.
        if std::net::TcpListener::bind(("127.0.0.1", port + 1)).is_ok() {
            return Ok(port);
        }
    }
    let fallback = std::net::TcpListener::bind(("127.0.0.1", 0))
        .context("Allocating fallback loopback port for local language server")?;
    Ok(fallback.local_addr()?.port())
}

fn is_port_bind_conflict(message: &str) -> bool {
    let lower = message.to_ascii_lowercase();
    lower.contains("address already in use")
        || lower.contains("only one usage of each socket address")
        || (lower.contains("bind") && lower.contains("port"))
}

impl Remote {
    #[cfg(test)]
    pub(crate) fn for_test_rpc(base: String) -> Self {
        Self {
            transport: RemoteTransport::Local {
                child: Arc::new(AsyncMutex::new(None)),
            },
            stdin: RemoteStdin::Child(Arc::new(AsyncMutex::new(None))),
            state: Arc::new(Mutex::new(LaunchState::default())),
            reader: tokio::spawn(std::future::pending()),
            http: OnceCell::new_with(Some(Client::builder().no_proxy().build().unwrap())),
            base,
            csrf: String::new(),
            remote_port: 0,
            version: String::new(),
            data_dir_mode: DataDirMode::default(),
            ls_proxy: ssh::LsProxyConfig::default(),
            managed_pid: AtomicU32::new(0),
        }
    }

    pub async fn connect_target(
        target: ResolvedTarget,
        ls_manager: &LsManager,
        custom_path: Option<&str>,
        data_dir_mode: DataDirMode,
        ls_proxy: &ssh::LsProxyConfig,
    ) -> Result<Self> {
        Self::connect_target_version(
            target,
            ls_manager,
            "",
            custom_path,
            data_dir_mode,
            ls_proxy,
        )
        .await
    }

    pub async fn connect_target_version(
        target: ResolvedTarget,
        ls_manager: &LsManager,
        version: &str,
        custom_path: Option<&str>,
        data_dir_mode: DataDirMode,
        ls_proxy: &ssh::LsProxyConfig,
    ) -> Result<Self> {
        let host_alias = target.host.alias.clone();
        let effective_proxy = ls_proxy.effective();
        match target.transport {
            TargetTransport::Local => {
                Box::pin(Self::connect_local(
                    &host_alias,
                    ls_manager,
                    version,
                    custom_path,
                    data_dir_mode,
                    effective_proxy,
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
                    effective_proxy,
                ))
                .await
            }
            TargetTransport::Ssh(settings) => {
                Box::pin(Self::connect_ssh_version(
                    *settings,
                    version,
                    custom_path,
                    data_dir_mode,
                    effective_proxy,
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
        ls_proxy: ssh::LsProxyConfig,
    ) -> Result<Self> {
        let app_data_dir = data_dir_mode.app_data_dir_name();
        if data_dir_mode.is_shared()
            && let Some(process) = detect_official_conflict_local(app_data_dir, None, false).await
        {
            return Err(official_conflict_error(host_alias, app_data_dir, &process));
        }

        let requested = (!version.trim().is_empty()).then_some(version.trim());
        let (binary_path, resolved_version) = ls_manager
            .resolve_local_launch_binary(requested, custom_path, &ls_proxy)
            .await?;

        let csrf = Uuid::new_v4().to_string();
        let override_version = ide_version_for_launch(&resolved_version);
        let env_plan = ls_proxy.env_plan();

        for attempt in 0..2 {
            // LS >= 2.42.0 treats `--https_server_port=0` as "disable HTTPS"; pass a free non-zero loopback port.
            let https_port = pick_local_https_port()?;
            let mut cmd = hidden_command(&binary_path.to_string_lossy());
            for key in &env_plan.unset {
                cmd.env_remove(key);
            }
            for (key, value) in &env_plan.set {
                cmd.env(key, value);
            }
            cmd.args([
                "--standalone",
                "--headless",
                &format!("--https_server_port={https_port}"),
                &format!("--csrf_token={csrf}"),
                &format!("--app_data_dir={app_data_dir}"),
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
                format!("Launching local language server {}", binary_path.display())
            })?;
            crate::process_job::assign_child(&child);
            let stdin = child.stdin.take().context("Missing local LS stdin")?;
            let stdout = child.stdout.take().context("Missing local LS stdout")?;
            let stderr = child.stderr.take().context("Missing local LS stderr")?;

            let state = Arc::new(Mutex::new(LaunchState::default()));
            let (port_tx, port_rx) = oneshot::channel();
            let reader = spawn_child_monitor(
                stdout,
                stderr,
                Some(resolved_version.clone()),
                state.clone(),
                port_tx,
            );

            let stdin = RemoteStdin::Child(Arc::new(AsyncMutex::new(Some(stdin))));
            match timeout(Duration::from_secs(30), port_rx).await {
                Ok(Ok((remote_port, version))) => {
                    let child_pid = child.id().unwrap_or(0);
                    return Ok(Self {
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
                        ls_proxy,
                        managed_pid: AtomicU32::new(child_pid),
                    });
                }
                result => {
                    reader.abort();
                    let _ = stdin.eof().await;
                    let _ = child.kill().await;
                    let _ = child.wait().await;
                    let last_msg = {
                        let guard = state.lock().unwrap();
                        guard
                            .error
                            .clone()
                            .or_else(|| guard.last_stderr.clone())
                    };
                    if result.is_ok()
                        && attempt == 0
                        && last_msg
                            .as_deref()
                            .is_some_and(is_port_bind_conflict)
                    {
                        continue;
                    }
                    if result.is_err() {
                        if let Some(detail) = last_msg {
                            bail!("Timed out starting the local language server ({detail}).");
                        }
                        bail!("Timed out starting the local language server.");
                    }
                    let message = last_msg.unwrap_or_else(|| {
                        "The local language server exited before opening its HTTPS listener."
                            .to_owned()
                    });
                    bail!("{message}");
                }
            }
        }
        unreachable!("loop always returns or bails")
    }

    async fn connect_wsl(
        host_alias: &str,
        distro: String,
        version: &str,
        custom_path: Option<&str>,
        data_dir_mode: DataDirMode,
        ls_proxy: ssh::LsProxyConfig,
    ) -> Result<Self> {
        let app_data_dir = data_dir_mode.app_data_dir_name();
        if data_dir_mode.is_shared()
            && let Some(process) = detect_official_conflict_wsl(&distro, app_data_dir, None).await
        {
            return Err(official_conflict_error(host_alias, app_data_dir, &process));
        }

        let csrf = Uuid::new_v4().to_string();
        let proxy_payload = ls_proxy.stdin_control_payload();
        let args = setup_args(
            "launch",
            version,
            &csrf,
            custom_path.unwrap_or(""),
            app_data_dir,
            proxy_payload.is_some(),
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
        crate::process_job::assign_child(&child);
        let stdin = child.stdin.take().context("Missing WSL LS stdin")?;
        let stdout = child.stdout.take().context("Missing WSL LS stdout")?;
        let stderr = child.stderr.take().context("Missing WSL LS stderr")?;

        let state = Arc::new(Mutex::new(LaunchState::default()));
        let (port_tx, port_rx) = oneshot::channel();
        let reader = spawn_child_monitor(stdout, stderr, None, state.clone(), port_tx);

        let stdin = RemoteStdin::Child(Arc::new(AsyncMutex::new(Some(stdin))));
        if let Some(payload) = proxy_payload {
            let _ = stdin.send_bytes(payload).await;
        }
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
            ls_proxy,
            managed_pid: AtomicU32::new(0),
        })
    }

    async fn connect_ssh_version(
        settings: ssh::SshSettings,
        version: &str,
        custom_path: Option<&str>,
        data_dir_mode: DataDirMode,
        ls_proxy: ssh::LsProxyConfig,
    ) -> Result<Self> {
        let host_alias = settings.host.alias.clone();
        let app_data_dir = data_dir_mode.app_data_dir_name();
        let pinned = ssh::acquire_pinned_handle(&settings).await?;
        let ssh = Arc::clone(pinned.handle());
        if data_dir_mode.is_shared()
            && let Some(process) = detect_official_conflict_ssh(&ssh, app_data_dir, None).await
        {
            // Keep the authenticated SSH connection in the short-lived pool (unpinned)
            // so stopping the conflict or immediately reconnecting does not re-prompt OTP.
            pinned.unpin();
            return Err(official_conflict_error(&host_alias, app_data_dir, &process));
        }
        let channel = ssh.channel_open_session().await?;
        let csrf = Uuid::new_v4().to_string();
        let proxy_payload = ls_proxy.stdin_control_payload();
        channel
            .exec(
                true,
                setup_command(
                    "launch",
                    version,
                    &csrf,
                    custom_path.unwrap_or(""),
                    app_data_dir,
                    proxy_payload.is_some(),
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
        if let Some(payload) = proxy_payload {
            let _ = stdin.send_bytes(payload).await;
        }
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
            transport: RemoteTransport::Ssh {
                ssh,
                pinned,
                forward,
            },
            stdin,
            state,
            reader,
            http: OnceCell::new(),
            base,
            csrf,
            remote_port,
            version,
            data_dir_mode,
            ls_proxy,
            managed_pid: AtomicU32::new(0),
        })
    }

    pub fn version(&self) -> &str {
        &self.version
    }

    pub fn ls_version(&self) -> &str {
        &self.version
    }

    pub fn managed_pid(&self) -> Option<u32> {
        if self.closed() {
            return None;
        }
        let pid = self.managed_pid.load(Ordering::Relaxed);
        if pid != 0 {
            return Some(pid);
        }
        match &self.transport {
            RemoteTransport::Local { child } => child
                .try_lock()
                .ok()
                .and_then(|guard| guard.as_ref().and_then(Child::id)),
            RemoteTransport::Wsl { .. } | RemoteTransport::Ssh { .. } => None,
        }
    }

    pub async fn get_ls_memory_usage(&self, host: &str) -> Result<LsMemoryInfo> {
        if self.closed() {
            bail!("Language server for host '{host}' is not running.");
        }
        let sample = match &self.transport {
            RemoteTransport::Local { .. } => match self.managed_pid() {
                Some(pid) => query_local_ls_memory(pid).await,
                None => None,
            },
            RemoteTransport::Wsl { distro, .. } => {
                let found = query_wsl_ls_memory(distro, self.managed_pid(), &self.csrf).await;
                if let Some((pid, _, _)) = &found {
                    self.managed_pid.store(*pid, Ordering::Relaxed);
                }
                found
            }
            RemoteTransport::Ssh { ssh, .. } => {
                let found = query_ssh_ls_memory(ssh, self.managed_pid(), &self.csrf).await;
                if let Some((pid, _, _)) = &found {
                    self.managed_pid.store(*pid, Ordering::Relaxed);
                }
                found
            }
        };
        let sampled_at_ms = crate::chat_ops::now_epoch_ms();
        match sample {
            Some((pid, rss_bytes, process_name)) => Ok(LsMemoryInfo {
                pid: Some(pid),
                rss_bytes,
                host: host.to_owned(),
                version: self.version.clone(),
                process_name,
                sampled_at_ms,
            }),
            None => Ok(LsMemoryInfo {
                pid: None,
                rss_bytes: 0,
                host: host.to_owned(),
                version: self.version.clone(),
                process_name: default_ls_process_name().to_owned(),
                sampled_at_ms,
            }),
        }
    }

    pub fn data_dir_mode(&self) -> DataDirMode {
        self.data_dir_mode
    }

    pub fn ls_proxy(&self) -> &ssh::LsProxyConfig {
        &self.ls_proxy
    }

    pub fn ls_proxy_runtime_state(&self) -> ssh::LsProxyRuntimeState {
        self.ls_proxy.runtime_state()
    }

    pub fn app_data_dir(&self) -> &'static str {
        self.data_dir_mode.app_data_dir_name()
    }

    pub async fn check_official_conflict(&self, host_alias: &str) -> Option<OfficialConflict> {
        if !self.data_dir_mode.is_shared() {
            return None;
        }
        let app_data_dir = self.app_data_dir();
        let detected = match &self.transport {
            RemoteTransport::Local { .. } => {
                detect_official_conflict_local(app_data_dir, Some(self.csrf.as_str()), true).await
            }
            RemoteTransport::Wsl { distro, .. } => {
                detect_official_conflict_wsl(distro, app_data_dir, Some(self.csrf.as_str())).await
            }
            RemoteTransport::Ssh { ssh, .. } => {
                detect_official_conflict_ssh(ssh, app_data_dir, Some(self.csrf.as_str())).await
            }
        }?;
        let client_name = official_client_display_name(app_data_dir);
        Some(OfficialConflict {
            host: host_alias.to_owned(),
            process: detected.process.clone(),
            reason: format!(
                "检测到{client_name}（{}）已启动，与当前共享模式共用数据目录 {}。为避免历史记录库并发写冲突，建议安全断开当前客户端或关闭官方客户端。",
                detected.process, app_data_dir
            ),
            app_data_dir: Some(app_data_dir.to_owned()),
            pid: detected.pid,
            command_preview: detected.command_preview,
            can_stop_process: detected.can_stop_process,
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
                let base_dir = home.join(".gemini").join(dir_name);
                tokio::task::spawn_blocking(move || -> Vec<String> {
                    let mut best: std::collections::HashMap<String, std::time::SystemTime> =
                        std::collections::HashMap::new();
                    let conv_dir = base_dir.join("conversations");
                    if let Ok(entries) = std::fs::read_dir(&conv_dir) {
                        for entry in entries.flatten() {
                            let name = entry.file_name();
                            let Some(name_str) = name.to_str() else {
                                continue;
                            };
                            let Some(id) = extract_disk_conversation_id(name_str) else {
                                continue;
                            };
                            let mtime = entry
                                .metadata()
                                .and_then(|m| m.modified())
                                .unwrap_or(std::time::UNIX_EPOCH);
                            best.entry(id.to_owned())
                                .and_modify(|prev| {
                                    if mtime > *prev {
                                        *prev = mtime;
                                    }
                                })
                                .or_insert(mtime);
                        }
                    }
                    let brain_dir = base_dir.join("brain");
                    if let Ok(entries) = std::fs::read_dir(&brain_dir) {
                        for entry in entries.flatten() {
                            let Ok(meta) = entry.metadata() else {
                                continue;
                            };
                            if !meta.is_dir() {
                                continue;
                            }
                            let name = entry.file_name();
                            let Some(name_str) = name.to_str() else {
                                continue;
                            };
                            if Uuid::parse_str(name_str).is_err() {
                                continue;
                            }
                            let mtime = meta.modified().unwrap_or(std::time::UNIX_EPOCH);
                            best.entry(name_str.to_owned())
                                .and_modify(|prev| {
                                    if mtime > *prev {
                                        *prev = mtime;
                                    }
                                })
                                .or_insert(mtime);
                        }
                    }
                    let mut rows: Vec<(std::time::SystemTime, String)> =
                        best.into_iter().map(|(id, mtime)| (mtime, id)).collect();
                    rows.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.cmp(&b.1)));
                    rows.into_iter().take(limit).map(|(_, id)| id).collect()
                })
                .await
                .unwrap_or_default()
            }
            RemoteTransport::Wsl { distro, .. } => {
                let script = r#"base="$HOME/.gemini/$1"; limit="$2"; dir="$base/conversations"; if [ -d "$dir" ]; then set --; for f in "$dir"/*.db "$dir"/*.pb; do [ -f "$f" ] && set -- "$@" "$f"; done; [ "$#" -gt 0 ] && ls -1t -- "$@" 2>/dev/null | head -n "$limit"; fi; brain="$base/brain"; if [ -d "$brain" ]; then ls -1t -- "$brain" 2>/dev/null | head -n "$limit"; fi"#;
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
                parse_disk_conversation_ids(&String::from_utf8_lossy(&out.stdout), limit)
            }
            RemoteTransport::Ssh { ssh, .. } => {
                let cmd = shell_words::join([
                    "sh",
                    "-c",
                    r#"base="$HOME/.gemini/$1"; limit="$2"; dir="$base/conversations"; if [ -d "$dir" ]; then set --; for f in "$dir"/*.db "$dir"/*.pb; do [ -f "$f" ] && set -- "$@" "$f"; done; [ "$#" -gt 0 ] && ls -1t -- "$@" 2>/dev/null | head -n "$limit"; fi; brain="$base/brain"; if [ -d "$brain" ]; then ls -1t -- "$brain" 2>/dev/null | head -n "$limit"; fi"#,
                    "antigravity-conv",
                    dir_name,
                    &limit.to_string(),
                ]);
                let Ok(Ok((_, stdout, _))) =
                    timeout(Duration::from_secs(6), ssh::exec_output(ssh, &cmd)).await
                else {
                    return Vec::new();
                };
                parse_disk_conversation_ids(&stdout, limit)
            }
        }
    }

    /// Scans `~/.gemini/<app_data_dir>/annotations/*.pbtxt` for official Antigravity
    /// `side_question_cascade_ids` entries so native `/btw` side chats can be hidden cleanly.
    pub async fn list_annotation_side_question_ids(&self) -> std::collections::HashSet<String> {
        let dir_name = self.app_data_dir();
        match &self.transport {
            RemoteTransport::Local { .. } => {
                let Some(home) = std::env::home_dir() else {
                    return std::collections::HashSet::new();
                };
                let ann_dir = home.join(".gemini").join(dir_name).join("annotations");
                tokio::task::spawn_blocking(move || -> std::collections::HashSet<String> {
                    let mut ids = std::collections::HashSet::new();
                    let Ok(entries) = std::fs::read_dir(&ann_dir) else {
                        return ids;
                    };
                    for entry in entries.flatten() {
                        let path = entry.path();
                        if path.extension().and_then(|s| s.to_str()) != Some("pbtxt") {
                            continue;
                        }
                        if let Ok(content) = std::fs::read_to_string(&path) {
                            for id in crate::chat_ops::extract_annotation_side_question_ids(&content) {
                                ids.insert(id);
                            }
                        }
                    }
                    ids
                })
                .await
                .unwrap_or_default()
            }
            RemoteTransport::Wsl { distro, .. } => {
                let script = r#"dir="$HOME/.gemini/$1/annotations"; [ -d "$dir" ] && grep -h 'side_question_cascade_ids:' "$dir"/*.pbtxt 2>/dev/null || true"#;
                let Ok(Ok(out)) = timeout(
                    Duration::from_secs(4),
                    hidden_command("wsl.exe")
                        .args(["-d", distro, "--exec", "sh", "-c", script, "antigravity-ann", dir_name])
                        .kill_on_drop(true)
                        .output(),
                )
                .await
                else {
                    return std::collections::HashSet::new();
                };
                crate::chat_ops::extract_annotation_side_question_ids(&String::from_utf8_lossy(
                    &out.stdout,
                ))
                .into_iter()
                .collect()
            }
            RemoteTransport::Ssh { ssh, .. } => {
                let cmd = shell_words::join([
                    "sh",
                    "-c",
                    r#"dir="$HOME/.gemini/$1/annotations"; [ -d "$dir" ] && grep -h 'side_question_cascade_ids:' "$dir"/*.pbtxt 2>/dev/null || true"#,
                    "antigravity-ann",
                    dir_name,
                ]);
                let Ok(Ok((_, stdout, _))) =
                    timeout(Duration::from_secs(5), ssh::exec_output(ssh, &cmd)).await
                else {
                    return std::collections::HashSet::new();
                };
                crate::chat_ops::extract_annotation_side_question_ids(&stdout)
                    .into_iter()
                    .collect()
            }
        }
    }

    /// Reads `~/.gemini/<app_data_dir>/brain/*/.system_generated/swarm/members.json` snapshots
    /// so conversation lists can surface live Swarm working / standby counts without opening the board.
    pub async fn list_swarm_members_snapshots(
        &self,
    ) -> std::collections::HashMap<String, serde_json::Value> {
        let dir_name = self.app_data_dir();
        match &self.transport {
            RemoteTransport::Local { .. } => {
                let Some(home) = std::env::home_dir() else {
                    return std::collections::HashMap::new();
                };
                let brain_dir = home.join(".gemini").join(dir_name).join("brain");
                tokio::task::spawn_blocking(move || {
                    let mut out = std::collections::HashMap::new();
                    let Ok(entries) = std::fs::read_dir(&brain_dir) else {
                        return out;
                    };
                    for entry in entries.flatten() {
                        let cid = entry.file_name().to_string_lossy().trim().to_owned();
                        if cid.is_empty() || cid.starts_with('.') {
                            continue;
                        }
                        let path = entry
                            .path()
                            .join(".system_generated")
                            .join("swarm")
                            .join("members.json");
                        if let Ok(raw) = std::fs::read_to_string(&path)
                            && let Ok(parsed) = serde_json::from_str::<serde_json::Value>(&raw)
                        {
                            out.insert(cid, parsed);
                        }
                    }
                    out
                })
                .await
                .unwrap_or_default()
            }
            RemoteTransport::Wsl { distro, .. } => {
                let script = r#"dir="$HOME/.gemini/$1/brain"; [ -d "$dir" ] || exit 0; for f in "$dir"/*/.system_generated/swarm/members.json; do [ -f "$f" ] || continue; cid="${f#$dir/}"; cid="${cid%%/*}"; printf '===SWARM:%s===\n' "$cid"; cat "$f"; printf '\n'; done"#;
                let Ok(Ok(out)) = timeout(
                    Duration::from_secs(4),
                    hidden_command("wsl.exe")
                        .args(["-d", distro, "--exec", "sh", "-c", script, "antigravity-swarm", dir_name])
                        .kill_on_drop(true)
                        .output(),
                )
                .await
                else {
                    return std::collections::HashMap::new();
                };
                parse_swarm_members_stream(&String::from_utf8_lossy(&out.stdout))
            }
            RemoteTransport::Ssh { ssh, .. } => {
                let cmd = shell_words::join([
                    "sh",
                    "-c",
                    r#"dir="$HOME/.gemini/$1/brain"; [ -d "$dir" ] || exit 0; for f in "$dir"/*/.system_generated/swarm/members.json; do [ -f "$f" ] || continue; cid="${f#$dir/}"; cid="${cid%%/*}"; printf '===SWARM:%s===\n' "$cid"; cat "$f"; printf '\n'; done"#,
                    "antigravity-swarm",
                    dir_name,
                ]);
                let Ok(Ok((_, stdout, _))) =
                    timeout(Duration::from_secs(4), ssh::exec_output(ssh, &cmd)).await
                else {
                    return std::collections::HashMap::new();
                };
                parse_swarm_members_stream(&stdout)
            }
        }
    }

    /// Reads `~/.gemini/<app_data_dir>/brain/<cascade_id>/.system_generated/swarm/{members.json, board.jsonl}`
    /// for a single conversation across Local / WSL / SSH. Missing files, permission errors, or timeouts
    /// degrade gracefully to an empty [`SwarmDiskState`] without blocking.
    pub async fn read_swarm_disk_state(&self, cascade_id: &str) -> SwarmDiskState {
        let trimmed = cascade_id.trim();
        if !is_safe_swarm_cascade_id(trimmed) {
            return SwarmDiskState::default();
        }
        let cid = trimmed.to_owned();
        let dir_name = self.app_data_dir();
        let nonce = uuid::Uuid::new_v4().simple().to_string();
        let members_marker = format!("{SWARM_DISK_MEMBERS_MARKER}:{nonce}");
        let board_marker = format!("{SWARM_DISK_BOARD_MARKER}:{nonce}");
        let script = r#"dir="$HOME/.gemini/$1/brain/$2/.system_generated/swarm"; [ -d "$dir" ] || exit 0; if [ -f "$dir/members.json" ]; then printf '%s\n' "$3"; head -c 2097152 "$dir/members.json" 2>/dev/null; printf '\n'; fi; if [ -f "$dir/board.jsonl" ]; then printf '%s\n' "$4"; tail -c 2097152 "$dir/board.jsonl" 2>/dev/null; printf '\n'; fi"#;

        match &self.transport {
            RemoteTransport::Local { .. } => {
                let Some(home) = std::env::home_dir() else {
                    return SwarmDiskState::default();
                };
                let swarm_dir = home
                    .join(".gemini")
                    .join(dir_name)
                    .join("brain")
                    .join(cid)
                    .join(".system_generated")
                    .join("swarm");
                tokio::task::spawn_blocking(move || read_swarm_disk_dir_local(&swarm_dir))
                    .await
                    .unwrap_or_default()
            }
            RemoteTransport::Wsl { distro, .. } => {
                let Ok(Ok(out)) = timeout(
                    Duration::from_secs(4),
                    hidden_command("wsl.exe")
                        .args([
                            "-d",
                            distro,
                            "--exec",
                            "sh",
                            "-c",
                            script,
                            "antigravity-swarm-one",
                            dir_name,
                            &cid,
                            &members_marker,
                            &board_marker,
                        ])
                        .kill_on_drop(true)
                        .output(),
                )
                .await
                else {
                    return SwarmDiskState::default();
                };
                parse_swarm_disk_state_stream_with_markers(
                    &String::from_utf8_lossy(&out.stdout),
                    &members_marker,
                    &board_marker,
                )
            }
            RemoteTransport::Ssh { ssh, .. } => {
                let cmd = shell_words::join([
                    "sh",
                    "-c",
                    script,
                    "antigravity-swarm-one",
                    dir_name,
                    &cid,
                    &members_marker,
                    &board_marker,
                ]);
                let Ok(Ok((_, stdout, _))) =
                    timeout(Duration::from_secs(4), ssh::exec_output(ssh, &cmd)).await
                else {
                    return SwarmDiskState::default();
                };
                parse_swarm_disk_state_stream_with_markers(&stdout, &members_marker, &board_marker)
            }
        }
    }

    async fn setup(&self, action: &str, version: &str) -> Result<()> {
        let app_data_dir = self.app_data_dir();
        let proxy_payload = self.ls_proxy.stdin_control_payload();
        match &self.transport {
            RemoteTransport::Ssh { ssh, .. } => timeout(Duration::from_secs(380), async {
                let mut channel = ssh.channel_open_session().await?;
                channel
                    .exec(
                        true,
                        setup_command(
                            action,
                            version,
                            "",
                            "",
                            app_data_dir,
                            proxy_payload.is_some(),
                        ),
                    )
                    .await?;
                if let Some(payload) = proxy_payload {
                    let _ = channel.data(&payload[..]).await;
                    let _ = channel.eof().await;
                }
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
            .context("Timed out preparing the language server upgrade")?,
            RemoteTransport::Wsl { distro, .. } => {
                let args = setup_args(
                    action,
                    version,
                    "",
                    "",
                    app_data_dir,
                    proxy_payload.is_some(),
                );
                let output = if let Some(payload) = proxy_payload {
                    let mut cmd = hidden_command("wsl.exe");
                    cmd.args(["-d", distro, "--exec"])
                        .args(&args)
                        .stdin(Stdio::piped())
                        .stdout(Stdio::piped())
                        .stderr(Stdio::piped())
                        .kill_on_drop(true);
                    let mut child = cmd
                        .spawn()
                        .context("Launching wsl.exe for language server upgrade")?;
                    if let Some(mut stdin) = child.stdin.take() {
                        let _ = stdin.write_all(&payload).await;
                        let _ = stdin.flush().await;
                        drop(stdin);
                    }
                    timeout(Duration::from_secs(380), child.wait_with_output())
                        .await
                        .context("Timed out preparing WSL language server upgrade")??
                } else {
                    timeout(
                        Duration::from_secs(380),
                        hidden_command("wsl.exe")
                            .args(["-d", distro, "--exec"])
                            .args(&args)
                            .kill_on_drop(true)
                            .output(),
                    )
                    .await
                    .context("Timed out preparing WSL language server upgrade")??
                };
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
                    .resolve_local_launch_binary(Some(latest_version()), None, &self.ls_proxy)
                    .await?;
                Ok(())
            }
            _ => self.setup("stage", latest_version()).await,
        }
    }

    pub async fn activate_version(
        &self,
        ls_manager: &LsManager,
        target: &ResolvedTarget,
    ) -> Result<()> {
        match &self.transport {
            RemoteTransport::Local { .. } => {
                ls_manager.write_active_marker(target, self.version()).await
            }
            _ => self.setup("activate", self.version()).await,
        }
    }

    pub async fn stop_for_upgrade(&self) -> Result<()> {
        let _ = self.stdin.eof().await;
        self.managed_pid.store(0, Ordering::Relaxed);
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
        let ssh_closed =
            matches!(&self.transport, RemoteTransport::Ssh { ssh, .. } if ssh.is_closed());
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
        self.managed_pid.store(0, Ordering::Relaxed);
        self.state.lock().unwrap().closed = true;
        match &self.transport {
            RemoteTransport::Local { child } | RemoteTransport::Wsl { child, .. } => {
                if let Some(mut proc) = child.lock().await.take() {
                    // Allow language_server a brief moment after stdin EOF to flush .pb/DB state cleanly.
                    if timeout(Duration::from_millis(700), proc.wait())
                        .await
                        .is_err()
                    {
                        let _ = proc.kill().await;
                        let _ = proc.wait().await;
                    }
                }
                self.reader.abort();
                Ok(())
            }
            RemoteTransport::Ssh {
                pinned, forward, ..
            } => {
                self.reader.abort();
                forward.abort();
                pinned.close_and_evict().await;
                Ok(())
            }
        }
    }

    pub fn is_ssh(&self) -> bool {
        matches!(self.transport, RemoteTransport::Ssh { .. })
    }

    pub fn ssh_handle(&self) -> Option<Arc<client::Handle<ssh::VerifyHost>>> {
        match &self.transport {
            RemoteTransport::Ssh { ssh, .. } => Some(Arc::clone(ssh)),
            _ => None,
        }
    }

    pub fn wsl_distro(&self) -> Option<&str> {
        match &self.transport {
            RemoteTransport::Wsl { distro, .. } => Some(distro.as_str()),
            _ => None,
        }
    }

    pub fn local_ls_port(&self) -> Option<u16> {
        Url::parse(&self.base).ok()?.port()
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
        let input = oauth_stdin_input(&oauth, callback)?;
        self.stdin
            .send_bytes(format!("{input}\n").into_bytes())
            .await
            .context("Could not send the callback to the language server")?;
        let mut state = self.state.lock().unwrap();
        if state.oauth_url.as_ref() == Some(&oauth) {
            state.callback_sent = true;
        }
        Ok(())
    }

    async fn read_certificate(&self) -> Result<CertificateDer<'static>> {
        match &self.transport {
            RemoteTransport::Local { .. } => read_certificate_local(self.remote_port).await,
            RemoteTransport::Wsl { distro, .. } => {
                read_certificate_wsl(distro, self.remote_port).await
            }
            RemoteTransport::Ssh { ssh, .. } => read_certificate_ssh(ssh, self.remote_port).await,
        }
    }

    async fn request_service(
        &self,
        service: &str,
        method: &str,
    ) -> Result<reqwest::RequestBuilder> {
        if self.waiting_for_callback() {
            bail!("The language server starts serving HTTPS after sign-in.");
        }
        let http = self
            .http
            .get_or_try_init(|| async {
                let cert = timeout(Duration::from_secs(5), self.read_certificate())
                    .await
                    .context("Timed out reading the language server TLS certificate")??;
                ls_http_client(cert)
            })
            .await?;
        Ok(http
            .post(format!("{}/{service}/{method}", self.base))
            .header("Connect-Protocol-Version", "1")
            .header("x-codeium-csrf-token", &self.csrf)
            .header("x-antigravity-csrf-token", &self.csrf))
    }

    async fn request(&self, method: &str) -> Result<reqwest::RequestBuilder> {
        self.request_service(SERVICE, method).await
    }

    async fn unary_response(
        &self,
        service: &str,
        method: &str,
        body: Value,
        timeout_dur: Duration,
    ) -> Result<Response> {
        Ok(self
            .request_service(service, method)
            .await?
            .timeout(timeout_dur)
            .json(&body)
            .send()
            .await?)
    }

    pub async fn readiness_probe(&self, method: &str) -> Result<Value> {
        self.unary_response(
            SERVICE,
            method,
            serde_json::json!({}),
            Duration::from_secs(20),
        )
        .await?
        .error_for_status()?
        .json()
        .await
        .map_err(|_| anyhow::anyhow!("Invalid JSON from {method}"))
    }

    pub async fn unary_response_with_timeout(
        &self,
        method: &str,
        body: Value,
        timeout_dur: Duration,
    ) -> Result<(reqwest::StatusCode, Value)> {
        let response = self
            .unary_response(SERVICE, method, body, timeout_dur)
            .await?;
        let status = response.status();
        let text = response
            .text()
            .await
            .with_context(|| format!("{SERVICE}/{method} returned HTTP {status}"))?;
        let trimmed = text.trim();
        let data = if trimmed.is_empty() {
            Value::Object(serde_json::Map::new())
        } else {
            serde_json::from_str::<Value>(trimmed)
                .unwrap_or_else(|_| serde_json::json!({ "message": trimmed }))
        };
        Ok((status, data))
    }

    pub async fn unary_service_with_timeout(
        &self,
        service: &str,
        method: &str,
        body: Value,
        timeout_dur: Duration,
    ) -> Result<Value> {
        let response = self
            .unary_response(service, method, body, timeout_dur)
            .await?;
        let status = response.status();
        let data: Value = response
            .json()
            .await
            .with_context(|| format!("{service}/{method} returned HTTP {status}"))?;
        if !status.is_success() {
            bail!(
                "{service}/{method}: {}",
                data["message"].as_str().unwrap_or(status.as_str())
            );
        }
        Ok(data)
    }

    pub async fn unary_service(&self, service: &str, method: &str, body: Value) -> Result<Value> {
        self.unary_service_with_timeout(service, method, body, Duration::from_secs(20))
            .await
    }

    pub async fn unary_with_timeout(
        &self,
        method: &str,
        body: Value,
        timeout_dur: Duration,
    ) -> Result<Value> {
        self.unary_service_with_timeout(SERVICE, method, body, timeout_dur)
            .await
    }

    pub async fn unary(&self, method: &str, body: Value) -> Result<Value> {
        self.unary_service(SERVICE, method, body).await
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

#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct SwarmDiskState {
    pub members_doc: Option<serde_json::Value>,
    pub board_jsonl: String,
}

const SWARM_DISK_MEMBERS_MARKER: &str = "===ANTICODE_SWARM_MEMBERS_V1===";
const SWARM_DISK_BOARD_MARKER: &str = "===ANTICODE_SWARM_BOARD_V1===";
const MAX_SWARM_DISK_FILE_BYTES: u64 = 2 * 1024 * 1024;

fn is_safe_swarm_cascade_id(cascade_id: &str) -> bool {
    let trimmed = cascade_id.trim();
    !trimmed.is_empty()
        && trimmed.len() <= 128
        && !trimmed.starts_with('-')
        && trimmed
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

fn read_swarm_disk_dir_local(swarm_dir: &std::path::Path) -> SwarmDiskState {
    use std::io::{Read, Seek, SeekFrom};

    let mut state = SwarmDiskState::default();

    let members_path = swarm_dir.join("members.json");
    if let Ok(meta) = std::fs::metadata(&members_path)
        && meta.is_file()
        && meta.len() <= MAX_SWARM_DISK_FILE_BYTES
        && let Ok(raw) = std::fs::read_to_string(&members_path)
        && let Ok(parsed) = serde_json::from_str::<serde_json::Value>(&raw)
    {
        state.members_doc = Some(parsed);
    }

    let board_path = swarm_dir.join("board.jsonl");
    if let Ok(mut file) = std::fs::File::open(&board_path)
        && let Ok(meta) = file.metadata()
        && meta.is_file()
    {
        let len = meta.len();
        let mut buf = Vec::new();
        let read_ok = if len <= MAX_SWARM_DISK_FILE_BYTES {
            file.read_to_end(&mut buf).is_ok()
        } else {
            file.seek(SeekFrom::End(-(MAX_SWARM_DISK_FILE_BYTES as i64)))
                .is_ok()
                && file.read_to_end(&mut buf).is_ok()
        };
        if read_ok && !buf.is_empty() {
            let text = String::from_utf8_lossy(&buf);
            if len > MAX_SWARM_DISK_FILE_BYTES {
                if let Some(pos) = text.find('\n') {
                    state.board_jsonl = text[pos + 1..].to_owned();
                }
            } else {
                state.board_jsonl = text.into_owned();
            }
        }
    }

    state
}

#[cfg(test)]
fn parse_swarm_disk_state_stream(raw: &str) -> SwarmDiskState {
    parse_swarm_disk_state_stream_with_markers(
        raw,
        SWARM_DISK_MEMBERS_MARKER,
        SWARM_DISK_BOARD_MARKER,
    )
}

fn parse_swarm_disk_state_stream_with_markers(
    raw: &str,
    members_marker: &str,
    board_marker: &str,
) -> SwarmDiskState {
    enum Section {
        None,
        Members,
        Board,
    }
    let mut section = Section::None;
    let mut members_buf = String::new();
    let mut board_buf = String::new();

    for line in raw.lines() {
        match section {
            Section::None => {
                if line == members_marker {
                    section = Section::Members;
                } else if line == board_marker {
                    section = Section::Board;
                }
            }
            Section::Members => {
                if line == board_marker {
                    section = Section::Board;
                } else {
                    members_buf.push_str(line);
                    members_buf.push('\n');
                }
            }
            Section::Board => {
                board_buf.push_str(line);
                board_buf.push('\n');
            }
        }
    }

    let members_doc = (!members_buf.trim().is_empty())
        .then(|| serde_json::from_str::<serde_json::Value>(members_buf.trim()).ok())
        .flatten();
    SwarmDiskState {
        members_doc,
        board_jsonl: board_buf,
    }
}

fn parse_swarm_members_stream(raw: &str) -> std::collections::HashMap<String, serde_json::Value> {
    let mut out = std::collections::HashMap::new();
    let mut current_id: Option<String> = None;
    let mut buf = String::new();
    let flush = |id_opt: &mut Option<String>,
                 body: &mut String,
                 map: &mut std::collections::HashMap<String, serde_json::Value>| {
        if let Some(cid) = id_opt.take()
            && !cid.is_empty()
            && let Ok(val) = serde_json::from_str::<serde_json::Value>(body.trim())
        {
            map.insert(cid, val);
        }
        body.clear();
    };
    for line in raw.lines() {
        if let Some(rest) = line.strip_prefix("===SWARM:")
            && let Some(cid) = rest.strip_suffix("===")
        {
            flush(&mut current_id, &mut buf, &mut out);
            current_id = Some(cid.trim().to_owned());
        } else if current_id.is_some() {
            buf.push_str(line);
            buf.push('\n');
        }
    }
    flush(&mut current_id, &mut buf, &mut out);
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn ls_tls_accepts_only_the_pinned_leaf_without_server_auth_usage() {
        use rcgen::{CertificateParams, ExtendedKeyUsagePurpose, KeyPair};
        use rustls::pki_types::PrivatePkcs8KeyDer;
        use tokio::io::AsyncReadExt;
        use tokio_rustls::TlsAcceptor;

        let mut params = CertificateParams::new(vec!["127.0.0.1".into()]).unwrap();
        params.extended_key_usages = vec![ExtendedKeyUsagePurpose::ClientAuth];
        let key = KeyPair::generate().unwrap();
        let cert = params.clone().self_signed(&key).unwrap().der().clone();
        let wrong_cert = params
            .self_signed(&KeyPair::generate().unwrap())
            .unwrap()
            .der()
            .clone();
        #[allow(deprecated)]
        let provider = Arc::new(rustls::crypto::ring::default_provider());
        let tls = rustls::ServerConfig::builder_with_provider(provider)
            .with_safe_default_protocol_versions()
            .unwrap()
            .with_no_client_auth()
            .with_single_cert(
                vec![cert.clone()],
                PrivatePkcs8KeyDer::from(key.serialize_der()).into(),
            )
            .unwrap();
        let acceptor = TlsAcceptor::from(Arc::new(tls));
        let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let url = format!("https://{}", listener.local_addr().unwrap());
        let server = tokio::spawn(async move {
            let (socket, _) = listener.accept().await.unwrap();
            assert!(acceptor.accept(socket).await.is_err());
            let (socket, _) = listener.accept().await.unwrap();
            let mut socket = acceptor.accept(socket).await.unwrap();
            let mut request = [0; 1024];
            assert!(socket.read(&mut request).await.unwrap() > 0);
            socket
                .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok")
                .await
                .unwrap();
            socket.shutdown().await.unwrap();
        });
        assert!(
            ls_http_client(wrong_cert)
                .unwrap()
                .get(&url)
                .send()
                .await
                .is_err()
        );
        let response = ls_http_client(cert).unwrap().get(&url).send().await.unwrap();
        assert_eq!(response.text().await.unwrap(), "ok");
        server.await.unwrap();
    }

    #[tokio::test]
    async fn readiness_probe_reports_http_status_without_the_rpc_error_body() {
        use tokio::io::AsyncReadExt;

        let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let remote = Remote::for_test_rpc(format!("http://{}", listener.local_addr().unwrap()));
        let server = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut request = [0; 4096];
            assert!(socket.read(&mut request).await.unwrap() > 0);
            let body = r#"{"message":"private response data"}"#;
            socket
                .write_all(
                    format!(
                        "HTTP/1.1 503 Service Unavailable\r\nContent-Length: {}\r\n\r\n{body}",
                        body.len()
                    )
                    .as_bytes(),
                )
                .await
                .unwrap();
        });
        let error = remote.readiness_probe("GetStatus").await.unwrap_err();
        let detail = format!("{error:#}");
        assert!(detail.contains("503"), "{detail}");
        assert!(!detail.contains("private response data"));
        server.await.unwrap();
    }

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
        let script = install_script();
        let run = |action: &str, version: &str, custom_path: &str| {
            std::process::Command::new("sh")
                .args([
                    "-c",
                    script.as_str(),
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
                    url.as_str(),
                    sha,
                    "2.40.1",
                    url.as_str(),
                    sha,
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
        assert!(args.split_whitespace().any(|arg| arg == "--headless"));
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

    #[cfg(target_os = "linux")]
    #[test]
    fn downloads_and_launches_arm64_ls_on_linux_arm64_hosts() {
        use std::os::unix::fs::PermissionsExt;

        let home = std::env::temp_dir().join(format!("agd-arm64-{}", Uuid::new_v4()));
        let fake_bin = home.join("fake-bin");
        let base = home.join(".antigravity-desktop");
        std::fs::create_dir_all(&fake_bin).unwrap();
        std::fs::create_dir_all(&base).unwrap();

        let arm64_artifact = home.join("arm64-artifact");
        std::fs::write(&arm64_artifact, "abc").unwrap();
        let arm64_url = Url::from_file_path(&arm64_artifact).unwrap();
        let arm64_sha = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";

        let fake_uname = fake_bin.join("uname");
        std::fs::write(
            &fake_uname,
            "#!/bin/sh\nif [ \"$1\" = \"-s\" ]; then echo Linux; elif [ \"$1\" = \"-m\" ]; then echo aarch64; else echo Linux; fi\n",
        )
        .unwrap();
        std::fs::set_permissions(&fake_uname, std::fs::Permissions::from_mode(0o755)).unwrap();

        let orig_path = std::env::var("PATH").unwrap_or_default();
        let test_path = format!("{}:{orig_path}", fake_bin.display());

        let script = install_script();
        let run_arm64 = |custom_path: &str| {
            std::process::Command::new("sh")
                .args([
                    "-c",
                    script.as_str(),
                    "antigravity-desktop",
                    "import sys; print(*sys.argv[1:])",
                    "fake-csrf",
                    "launch",
                    "",
                    "2.40.1",
                    custom_path,
                    "antigravity",
                    "2.40.1",
                    "https://example.invalid/x64-should-not-be-used",
                    "0000000000000000000000000000000000000000000000000000000000000000",
                    arm64_url.as_str(),
                    arm64_sha,
                ])
                .env("HOME", &home)
                .env("PATH", &test_path)
                .output()
                .unwrap()
        };

        // 1. Auto-downloads the ARM64 artifact (ignoring the x64 URL), verifies SHA-256, and launches
        let auto_out = run_arm64("");
        assert!(
            auto_out.status.success(),
            "auto ARM64 download launch failed: {}",
            String::from_utf8_lossy(&auto_out.stderr)
        );
        assert!(String::from_utf8_lossy(&auto_out.stdout).contains("AGD_VERSION: 2.40.1"));
        assert_eq!(
            std::fs::read(base.join("versions/2.40.1/language_server")).unwrap(),
            b"abc"
        );

        // 2. With an imported ARM64 binary marked active, launch uses the imported copy directly
        let imported_dir = base.join("versions/imported-e8d41217");
        std::fs::create_dir_all(&imported_dir).unwrap();
        std::fs::write(imported_dir.join("language_server"), "arm64-bin").unwrap();
        std::fs::write(imported_dir.join(".source"), "imported\n").unwrap();
        std::fs::write(base.join("installed-version"), "imported-e8d41217\n").unwrap();

        let imported_out = run_arm64("");
        assert!(
            imported_out.status.success(),
            "imported ARM64 launch failed: {}",
            String::from_utf8_lossy(&imported_out.stderr)
        );
        assert!(String::from_utf8_lossy(&imported_out.stdout).contains("AGD_VERSION: imported-e8d41217"));

        // 3. With a custom executable path, launch also succeeds on ARM64
        let custom = home.join("custom_arm64_ls");
        std::fs::write(&custom, "custom-arm64").unwrap();
        std::fs::set_permissions(&custom, std::fs::Permissions::from_mode(0o700)).unwrap();
        let custom_out = run_arm64(&custom.to_string_lossy());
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
            https_port(
                "server.go:1711] Language server listening on fixed port at 63408 for HTTPS (gRPC)"
            ),
            Some(63408)
        );
        assert_eq!(
            https_port("Language server listening on random port at 40001 for HTTP"),
            None
        );
    }

    #[test]
    fn picks_free_local_https_port_and_detects_bind_conflicts() {
        let port = pick_local_https_port().expect("should allocate loopback port");
        assert!(port > 0);
        assert!(is_port_bind_conflict("listen tcp 127.0.0.1:42000: bind: address already in use"));
        assert!(is_port_bind_conflict(
            "Only one usage of each socket address (protocol/network address/port) is normally permitted."
        ));
        assert!(!is_port_bind_conflict("connection refused"));
    }

    #[cfg(unix)]
    #[test]
    fn supervise_script_replaces_zero_https_port_with_free_port() {
        let mut child = std::process::Command::new("python3")
            .args([
                "-c",
                supervise_script().as_str(),
                "python3",
                "-c",
                "import sys; print(' '.join(sys.argv[1:]), flush=True)",
                "--standalone",
                "--https_server_port=0",
                "--csrf_token=abc",
            ])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .expect("python3 supervise.py spawn failed");
        let _keep_stdin_open = child.stdin.take();
        let out = child
            .wait_with_output()
            .expect("python3 supervise.py wait failed");
        assert!(
            out.status.success(),
            "supervise.py failed: {}",
            String::from_utf8_lossy(&out.stderr)
        );
        let stdout = String::from_utf8_lossy(&out.stdout);
        let port_arg = stdout
            .split_whitespace()
            .find_map(|tok| tok.strip_prefix("--https_server_port="))
            .expect("missing --https_server_port arg");
        let port: u16 = port_arg.parse().expect("port must be numeric u16");
        assert!(port > 0, "expected non-zero HTTPS port, got {port}");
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
            oauth_stdin_input(
                oauth,
                "http://localhost:4444/auth/callback?code=example&state=abcd"
            )
            .is_ok()
        );
        assert!(
            oauth_stdin_input(
                oauth,
                "http://localhost:5555/auth/callback?code=example&state=abcd"
            )
            .is_err()
        );
        assert!(
            oauth_stdin_input(
                oauth,
                "http://localhost:4444/auth/callback?code=example&state=other"
            )
            .is_err()
        );
    }

    #[test]
    fn hosted_antigravity_callback_uses_the_authorization_code() {
        let oauth = "https://accounts.google.com/o/oauth2/auth?state=abcd&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback";
        assert_eq!(
            oauth_stdin_input(oauth, "4/0Ab-example_").unwrap(),
            "4/0Ab-example_"
        );
        assert!(oauth_stdin_input(oauth, "").is_err());
        assert!(
            oauth_stdin_input(
                oauth,
                "https://antigravity.google/oauth-callback?code=example"
            )
            .is_err()
        );
        assert!(oauth_stdin_input(oauth, "4/example second").is_err());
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
        assert!(is_conflicting_ls_cmdline(
            r#"C:\Users\me\AppData\Local\Programs\antigravity\resources\bin\language_server.exe --standalone --app_data_dir antigravity --enable_sidecars"#,
            Some("mine-123"),
        ));
        assert!(is_conflicting_ls_cmdline(
            r#"C:\Users\me\.antigravity-desktop\versions\2.40.1\language_server.exe --app_data_dir=antigravity --csrf_token=orphan-999"#,
            Some("mine-123"),
        ));
        assert!(!is_conflicting_ls_cmdline(
            r#"C:\Users\me\.antigravity-desktop\versions\2.40.1\language_server.exe --app_data_dir=antigravity --csrf_token=mine-123"#,
            Some("mine-123"),
        ));
        assert!(!is_conflicting_ls_cmdline(
            r#"C:\Users\me\.antigravity-desktop\versions\imported-ba3ffebc\language_server.exe --app_data_dir=antigravity-desktop --csrf_token=other"#,
            Some("mine-123"),
        ));
        assert!(!is_conflicting_ls_cmdline(
            r#"language_server.exe --app_data_dir antigravity-cli --csrf_token=other"#,
            Some("mine-123"),
        ));
        assert!(is_conflicting_ls_cmdline(
            "/home/u/.antigravity-hub-server/bin/language_server --standalone",
            None,
        ));
        assert!(!is_conflicting_ls_cmdline("bash -c echo hello", None));
        // Stable mode does not conflict with Insiders processes.
        assert!(!is_conflicting_ls_cmdline(
            "/Applications/Antigravity Insiders.app/Contents/Resources/bin/language_server --app_data_dir=antigravity-insiders --csrf_token=other",
            Some("mine-123"),
        ));
        assert!(!is_conflicting_ls_cmdline(
            "/Applications/Antigravity Insiders.app/Contents/Resources/bin/language_server --standalone",
            Some("mine-123"),
        ));
        assert!(!is_conflicting_ls_cmdline(
            "/home/u/.antigravity-insiders-server/bin/language_server --standalone",
            None,
        ));
    }

    #[test]
    fn detects_insiders_conflicts_independently_from_stable() {
        assert!(is_conflicting_ls_cmdline_for_dir(
            "/Applications/Antigravity Insiders.app/Contents/Resources/bin/language_server --app_data_dir=antigravity-insiders --csrf_token=other",
            ssh::OFFICIAL_INSIDERS_DATA_DIR,
            Some("mine-123"),
        ));
        assert!(is_conflicting_ls_cmdline_for_dir(
            "/Applications/Antigravity - Insiders.app/Contents/Resources/bin/language_server --standalone",
            ssh::OFFICIAL_INSIDERS_DATA_DIR,
            Some("mine-123"),
        ));
        assert!(is_conflicting_ls_cmdline_for_dir(
            r#"C:\Users\me\AppData\Local\Programs\Antigravity Insiders\resources\bin\language_server.exe --standalone"#,
            ssh::OFFICIAL_INSIDERS_DATA_DIR,
            None,
        ));
        assert!(is_conflicting_ls_cmdline_for_dir(
            "/home/u/.antigravity-insiders-server/bin/language_server --standalone",
            ssh::OFFICIAL_INSIDERS_DATA_DIR,
            None,
        ));
        // Own csrf is ignored.
        assert!(!is_conflicting_ls_cmdline_for_dir(
            "/home/u/.antigravity-desktop/versions/2.43.0/language_server --app_data_dir=antigravity-insiders --csrf_token=mine-123",
            ssh::OFFICIAL_INSIDERS_DATA_DIR,
            Some("mine-123"),
        ));
        // Stable & isolated processes do not conflict with Insiders mode.
        assert!(!is_conflicting_ls_cmdline_for_dir(
            "/Applications/Antigravity.app/Contents/Resources/bin/language_server --app_data_dir=antigravity --csrf_token=other",
            ssh::OFFICIAL_INSIDERS_DATA_DIR,
            Some("mine-123"),
        ));
        assert!(!is_conflicting_ls_cmdline_for_dir(
            "/Applications/Antigravity.app/Contents/Resources/bin/language_server --standalone",
            ssh::OFFICIAL_INSIDERS_DATA_DIR,
            None,
        ));
        assert!(!is_conflicting_ls_cmdline_for_dir(
            "/home/u/.antigravity-desktop/versions/2.43.0/language_server --app_data_dir=antigravity-desktop --csrf_token=other",
            ssh::OFFICIAL_INSIDERS_DATA_DIR,
            Some("mine-123"),
        ));
    }

    #[test]
    fn parses_disk_conversation_ids_for_db_pb_and_brain_uuids() {
        let out = "\
/home/u/.gemini/antigravity/conversations/177d3796-5618-44aa-9386-c7070043584a.db\n\
/home/u/.gemini/antigravity/conversations/177d3796-5618-44aa-9386-c7070043584a.db-shm\n\
/home/u/.gemini/antigravity/conversations/177d3796-5618-44aa-9386-c7070043584a.db-wal\n\
/home/u/.gemini/antigravity/conversations/bbb-222.pb\n\
/home/u/.gemini/antigravity/conversations/177d3796-5618-44aa-9386-c7070043584a.db\n\
/home/u/.gemini/antigravity/conversations/not-a-conv.txt\n\
23766c2d-6d64-408b-b8de-898d78a441f3\n";
        assert_eq!(
            parse_disk_conversation_ids(out, 4),
            [
                "177d3796-5618-44aa-9386-c7070043584a",
                "bbb-222",
                "23766c2d-6d64-408b-b8de-898d78a441f3",
            ]
        );
        assert_eq!(
            parse_disk_conversation_ids(out, 2),
            ["177d3796-5618-44aa-9386-c7070043584a", "bbb-222"]
        );
    }

    #[test]
    fn sanitizes_ide_version_and_parses_process_lines() {
        assert_eq!(ide_version_for_launch("2.40.1"), "2.40.1");
        assert_eq!(ide_version_for_launch("2.42.0"), "2.42.0");
        assert_eq!(
            ide_version_for_launch("imported-ba3ffebc"),
            latest_version()
        );
        assert_eq!(ide_version_for_launch("custom"), latest_version());
        assert_eq!(ide_version_for_launch(""), latest_version());

        assert_eq!(
            parse_ps_pid_and_cmdline("  4123 /opt/language_server --app_data_dir antigravity"),
            Some((4123, "/opt/language_server --app_data_dir antigravity"))
        );
        assert_eq!(
            parse_windows_cim_pid_and_cmdline("39660\tC:\\ls.exe --app_data_dir antigravity"),
            Some((39660, "C:\\ls.exe --app_data_dir antigravity"))
        );
        assert_eq!(
            sanitize_cmdline_preview("ls.exe --csrf_token=secret-123 --app_data_dir antigravity"),
            "ls.exe --csrf_token=*** --app_data_dir antigravity"
        );
    }

    #[test]
    fn ls_memory_info_serializes_with_camel_case_keys() {
        let info = LsMemoryInfo {
            pid: Some(4242),
            rss_bytes: 512 * 1024 * 1024,
            host: "wsl:Ubuntu-24.04".into(),
            version: "2.40.1".into(),
            process_name: "language_server".into(),
            sampled_at_ms: 1_760_000_000_000,
        };
        let value = serde_json::to_value(&info).unwrap();
        assert_eq!(value["pid"], 4242);
        assert_eq!(value["rssBytes"], 512 * 1024 * 1024);
        assert_eq!(value["host"], "wsl:Ubuntu-24.04");
        assert_eq!(value["version"], "2.40.1");
        assert_eq!(value["processName"], "language_server");
        assert_eq!(value["sampledAtMs"], 1_760_000_000_000u64);

        let decoded: LsMemoryInfo = serde_json::from_value(value).unwrap();
        assert_eq!(decoded, info);

        let no_pid: LsMemoryInfo = serde_json::from_str(
            r#"{"pid":null,"rssBytes":0,"host":"local","version":"2.40.1","processName":"language_server","sampledAtMs":100}"#,
        )
        .unwrap();
        assert_eq!(no_pid.pid, None);
        assert_eq!(no_pid.rss_bytes, 0);
    }

    #[test]
    fn parses_linux_proc_status_vm_rss_and_process_name() {
        let sample = "\
Name:\tlanguage_server
Umask:\t0022
State:\tS (sleeping)
Tgid:\t9012
VmPeak:\t 1234568 kB
VmSize:\t  987654 kB
VmRSS:\t  245760 kB
RssAnon:\t 200000 kB
";
        assert_eq!(parse_proc_status_vm_rss_bytes(sample), Some(245_760 * 1024));
        assert_eq!(
            parse_proc_status_name(sample).as_deref(),
            Some("language_server")
        );

        assert_eq!(
            parse_proc_status_vm_rss_bytes("VmRSS:\t512 MB\n"),
            Some(512 * 1024 * 1024)
        );
        assert_eq!(
            parse_proc_status_vm_rss_bytes("VmRSS:\t2 GB\n"),
            Some(2 * 1024 * 1024 * 1024)
        );
        assert_eq!(
            parse_proc_status_vm_rss_bytes("VmRSS:\t4096 B\n"),
            Some(4096)
        );
        assert_eq!(parse_proc_status_vm_rss_bytes("Name:\tfoo\n"), None);
        assert_eq!(parse_proc_status_vm_rss_bytes(""), None);
    }

    #[test]
    fn parses_ps_rss_and_selects_managed_ls_excluding_supervisor_wrappers() {
        assert_eq!(
            parse_ps_rss_kb_to_bytes("   131072 \n"),
            Some(131_072 * 1024)
        );
        assert_eq!(parse_ps_rss_kb_to_bytes("  \n"), None);
        assert_eq!(parse_ps_rss_kb_to_bytes("not-a-number"), None);

        assert_eq!(
            parse_ps_pid_rss_comm("  4123  245760 /opt/antigravity/language_server"),
            Some((4123, 245_760 * 1024, "language_server".into()))
        );
        assert_eq!(parse_ps_pid_rss_comm("bad line"), None);

        let ps_table = "\
  100   12000 sh -c ps -eo pid=,rss=,args= --csrf_token=tok-abc-123
  101   18432 python3 -c import os /home/u/.antigravity-desktop/versions/2.40.1/language_server --standalone --csrf_token=tok-abc-123
  102  420000 /home/u/.antigravity-desktop/versions/2.40.1/language_server --standalone --https_server_port=0 --csrf_token=tok-abc-123 --app_data_dir=antigravity
  103  510000 /home/u/.antigravity-desktop/versions/2.40.1/language_server --standalone --https_server_port=0 --csrf_token=tok-abc-123-extra
  104  600000 /home/u/.antigravity-desktop/versions/2.40.1/language_server --standalone --https_server_port=0 --csrf_token=other-token
";
        assert_eq!(
            find_managed_ls_in_ps_output(ps_table, "tok-abc-123"),
            Some((102, 420_000 * 1024, "language_server".into()))
        );
        assert_eq!(find_managed_ls_in_ps_output(ps_table, "missing-tok"), None);
        assert_eq!(find_managed_ls_in_ps_output(ps_table, ""), None);

        // Handles paths containing spaces cleanly
        let spaced = "  555  300000 /Users/Alice Smith/Antigravity/language_server --standalone --csrf_token=tok-space\n";
        assert_eq!(
            find_managed_ls_in_ps_output(spaced, "tok-space"),
            Some((555, 300_000 * 1024, "language_server".into()))
        );
    }

    #[test]
    fn parses_windows_cim_and_tasklist_csv_memory_outputs() {
        assert_eq!(
            parse_windows_cim_memory_line("39660\t268435456\tlanguage_server.exe\r\n"),
            Some((39660, 268_435_456, "language_server.exe".into()))
        );
        assert_eq!(
            parse_windows_cim_memory_line("39660\t1048576"),
            Some((39660, 1_048_576, "language_server.exe".into()))
        );
        assert_eq!(parse_windows_cim_memory_line(""), None);
        assert_eq!(parse_windows_cim_memory_line("bad\tline"), None);

        // English / Chinese Windows CSV format
        assert_eq!(
            parse_windows_tasklist_csv_line(
                "\"language_server.exe\",\"12345\",\"Console\",\"1\",\"245,760 K\""
            ),
            Some((12345, 245_760 * 1024, "language_server.exe".into()))
        );
        // German dot grouping
        assert_eq!(
            parse_windows_tasklist_csv_line(
                "\"language_server.exe\",\"12345\",\"Console\",\"1\",\"1.048.576 K\""
            ),
            Some((12345, 1_048_576 * 1024, "language_server.exe".into()))
        );
        // French NBSP grouping + Ko unit
        assert_eq!(
            parse_windows_tasklist_csv_line(
                "\"language_server.exe\",\"12345\",\"Console\",\"1\",\"245\u{a0}760 Ko\""
            ),
            Some((12345, 245_760 * 1024, "language_server.exe".into()))
        );
        // Non-matching tasklist info banners do not panic
        assert_eq!(
            parse_windows_tasklist_csv_line(
                "INFO: No tasks are running which match the specified criteria."
            ),
            None
        );
        assert_eq!(
            parse_windows_tasklist_csv_line("信息: 没有运行的任务匹配指定标准。"),
            None
        );
    }

    #[test]
    fn smooth_restart_guard_enforces_idle_cooldown_and_force_override() {
        // First restart when idle succeeds
        assert_eq!(can_smooth_restart(0, None, 1_000_000, false), Ok(()));

        // Active stream blocks non-forced restart
        let active_err = can_smooth_restart(2, None, 1_000_000, false).unwrap_err();
        assert!(active_err.contains("2 个活跃对话流"), "got: {active_err}");
        assert!(!active_err.contains('\u{00b7}'), "no middle dot allowed");

        // Force overrides active stream check
        assert_eq!(can_smooth_restart(2, None, 1_000_000, true), Ok(()));

        // Cooldown blocks restart within 10 minutes
        let last = 1_000_000;
        let early_err = can_smooth_restart(0, Some(last), last + 120_000, false).unwrap_err();
        assert!(early_err.contains("8 分钟"), "got: {early_err}");
        assert!(!early_err.contains('\u{00b7}'), "no middle dot allowed");

        let near_edge_err =
            can_smooth_restart(0, Some(last), last + SMOOTH_RESTART_COOLDOWN_MS - 1, false)
                .unwrap_err();
        assert!(near_edge_err.contains("1 秒"), "got: {near_edge_err}");

        // Force overrides cooldown
        assert_eq!(
            can_smooth_restart(0, Some(last), last + 5_000, true),
            Ok(())
        );

        // Exact 10-minute boundary and after cooldown succeeds
        assert_eq!(
            can_smooth_restart(0, Some(last), last + SMOOTH_RESTART_COOLDOWN_MS, false),
            Ok(())
        );
        assert_eq!(
            can_smooth_restart(
                0,
                Some(last),
                last + SMOOTH_RESTART_COOLDOWN_MS + 30_000,
                false
            ),
            Ok(())
        );

        // Backward clock jump does not underflow or panic
        assert!(can_smooth_restart(0, Some(last), last - 5_000, false).is_err());
        assert_eq!(
            can_smooth_restart(0, Some(last), last - 5_000, true),
            Ok(())
        );
    }

    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn live_local_linux_memory_query_reads_current_process() {
        let self_pid = std::process::id();
        let (pid, rss_bytes, name) = query_local_ls_memory(self_pid)
            .await
            .expect("should read current Linux process memory from /proc");
        assert_eq!(pid, self_pid);
        assert!(rss_bytes > 0, "expected non-zero RSS for current process");
        assert!(!name.is_empty(), "expected non-empty process name");
    }

    #[test]
    fn setup_args_normalizes_embedded_unix_scripts_to_lf() {
        assert_eq!(
            normalize_unix_script("set -eu\r\necho ok\r\n"),
            "set -eu\necho ok\n"
        );
        assert_eq!(
            normalize_unix_script("set -eu\recho ok\r"),
            "set -eu\necho ok\n"
        );
        let args = setup_args("launch", "", "fake-csrf", "", "antigravity", false);
        assert!(!args[2].contains('\r'), "install.sh must use LF line endings");
        assert!(args[2].starts_with("set -eu\n"));
        assert!(!args[4].contains('\r'), "supervise.py must use LF line endings");
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn normalized_crlf_shell_script_executes_under_posix_sh() {
        let crlf_script = "set -eu\r\nprintf 'ok\\n'\r\n";
        let normalized = normalize_unix_script(crlf_script);
        let output = std::process::Command::new("sh")
            .args(["-c", &normalized, "antigravity-desktop"])
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "sh failed: {}",
            String::from_utf8_lossy(&output.stderr)
        );
        assert_eq!(output.stdout, b"ok\n");
    }

    #[test]
    fn parses_swarm_disk_state_stream_and_degrades_gracefully() {
        let raw = format!(
            "{SWARM_DISK_MEMBERS_MARKER}\n\
            {{\"title\":\"Mobile Swarm\",\"members\":{{\"worker-a\":{{\"conversation_id\":\"11111111-2222-3333-4444-555555555555\"}}}}}}\n\
            {SWARM_DISK_BOARD_MARKER}\n\
            {{\"seq\":1,\"agent\":\"coordinator\",\"kind\":\"brief\",\"text\":\"@worker-a do it\"}}\n\
            {{\"seq\":2,\"agent\":\"worker-a\",\"text\":\"@coordinator [done] finished\\n{SWARM_DISK_MEMBERS_MARKER}\"}}\n"
        );
        let parsed = parse_swarm_disk_state_stream(&raw);
        let doc = parsed.members_doc.expect("members_doc should parse");
        assert_eq!(doc["title"], "Mobile Swarm");
        assert!(parsed.board_jsonl.contains("\"seq\":1"));
        assert!(parsed.board_jsonl.contains("\"seq\":2"));
        assert!(parsed.board_jsonl.contains(SWARM_DISK_MEMBERS_MARKER));

        // Corrupted members JSON degrades to None while keeping board_jsonl
        let broken = format!(
            "{SWARM_DISK_MEMBERS_MARKER}\n{{not-valid-json\n{SWARM_DISK_BOARD_MARKER}\n{{\"seq\":3}}\n"
        );
        let parsed_broken = parse_swarm_disk_state_stream(&broken);
        assert!(parsed_broken.members_doc.is_none());
        assert!(parsed_broken.board_jsonl.contains("\"seq\":3"));

        // Nonce-scoped markers defeat forged static markers inside corrupted members.json
        let m_mk = format!("{SWARM_DISK_MEMBERS_MARKER}:deadbeef");
        let b_mk = format!("{SWARM_DISK_BOARD_MARKER}:deadbeef");
        let forged = format!(
            "{m_mk}\n{{\"title\":\"{SWARM_DISK_BOARD_MARKER}\",\"members\":{{}}}}\n{b_mk}\n{{\"seq\":9}}\n"
        );
        let parsed_forged = parse_swarm_disk_state_stream_with_markers(&forged, &m_mk, &b_mk);
        assert_eq!(
            parsed_forged.members_doc.as_ref().unwrap()["title"],
            SWARM_DISK_BOARD_MARKER
        );
        assert!(parsed_forged.board_jsonl.contains("\"seq\":9"));

        // Safe cascade id check rejects path traversal
        assert!(is_safe_swarm_cascade_id("72b38824-3dff-4c73-a34b-f2a70695e664"));
        assert!(!is_safe_swarm_cascade_id("../etc/passwd"));
        assert!(!is_safe_swarm_cascade_id("a/b"));
        assert!(!is_safe_swarm_cascade_id(""));
    }

    #[test]
    fn reads_local_swarm_disk_dir_and_handles_missing() {
        let missing = std::env::temp_dir().join(format!("anticode-swarm-missing-{}", uuid::Uuid::new_v4()));
        let empty = read_swarm_disk_dir_local(&missing);
        assert!(empty.members_doc.is_none());
        assert!(empty.board_jsonl.is_empty());

        let dir = std::env::temp_dir().join(format!("anticode-swarm-disk-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(
            dir.join("members.json"),
            r#"{"title":"Demo","members":{"w1":{"conversation_id":"11111111-2222-3333-4444-555555555555"}}}"#,
        )
        .unwrap();
        std::fs::write(
            dir.join("board.jsonl"),
            "{\"seq\":1,\"agent\":\"w1\",\"text\":\"hi\"}\n",
        )
        .unwrap();

        let state = read_swarm_disk_dir_local(&dir);
        assert_eq!(state.members_doc.as_ref().unwrap()["title"], "Demo");
        assert!(state.board_jsonl.contains("\"agent\":\"w1\""));

        let _ = std::fs::remove_dir_all(dir);
    }

    #[cfg(unix)]
    #[test]
    fn install_sh_proxy_header_applies_direct_and_custom_and_preserves_remaining_stdin() {
        use std::io::Write as _;

        // Extract the exact proxy_via_stdin parsing snippet from install.sh and run it
        // in front of a tiny python child that prints env + remaining stdin bytes.
        let install = install_script();
        let start = install
            .find("if [ \"$proxy_via_stdin\" = 1 ]; then")
            .expect("install.sh must contain proxy_via_stdin block");
        let end = install[start..]
            .find("\nfi\n")
            .map(|rel| start + rel + 4)
            .expect("install.sh proxy block must terminate with fi");
        let proxy_block = &install[start..end];

        let harness = format!(
            "set -eu\nproxy_via_stdin=\"$1\"\n{proxy_block}\nexec python3 -c 'import json, os, sys; print(json.dumps({{\"HTTP_PROXY\": os.environ.get(\"HTTP_PROXY\"), \"HTTPS_PROXY\": os.environ.get(\"HTTPS_PROXY\"), \"ALL_PROXY\": os.environ.get(\"ALL_PROXY\"), \"NO_PROXY\": os.environ.get(\"NO_PROXY\"), \"no_proxy\": os.environ.get(\"no_proxy\"), \"AGY_LLM_GATEWAY_PROXY_URL\": os.environ.get(\"AGY_LLM_GATEWAY_PROXY_URL\"), \"stdin\": sys.stdin.read()}}))'\n"
        );

        // 1. Direct mode strips polluted proxy vars, sets NO_PROXY=*, and preserves trailing stdin
        let direct_payload = ssh::LsProxyConfig {
            mode: ssh::LsProxyMode::Direct,
            url: String::new(),
            no_proxy: String::new(),
        }
        .stdin_control_payload()
        .unwrap();
        let mut direct_child = std::process::Command::new("sh")
            .args(["-c", &harness, "agd-test", "1"])
            .env("HTTP_PROXY", "http://polluted:8080")
            .env("HTTPS_PROXY", "http://polluted:8080")
            .env("ALL_PROXY", "socks5://polluted:1080")
            .env("AGY_LLM_GATEWAY_PROXY_URL", "http://bad:9999")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        {
            let mut stdin = direct_child.stdin.take().unwrap();
            stdin.write_all(&direct_payload).unwrap();
            stdin.write_all(b"oauth-callback-payload\n").unwrap();
        }
        let out = direct_child.wait_with_output().unwrap();
        assert!(
            out.status.success(),
            "direct sh failed: {}",
            String::from_utf8_lossy(&out.stderr)
        );
        let direct_json: serde_json::Value = serde_json::from_slice(&out.stdout).unwrap();
        assert!(direct_json["HTTP_PROXY"].is_null());
        assert!(direct_json["HTTPS_PROXY"].is_null());
        assert!(direct_json["ALL_PROXY"].is_null());
        assert!(direct_json["AGY_LLM_GATEWAY_PROXY_URL"].is_null());
        assert_eq!(direct_json["NO_PROXY"], "*");
        assert_eq!(direct_json["no_proxy"], "*");
        assert_eq!(direct_json["stdin"], "oauth-callback-payload\n");

        // 2. Custom mode with shell-special chars in password injects verbatim without shell expansion
        let custom_url = "socks5h://u:p$HOME'quote@127.0.0.1:7891";
        let custom_payload = ssh::LsProxyConfig {
            mode: ssh::LsProxyMode::Custom,
            url: custom_url.into(),
            no_proxy: "*.corp.local".into(),
        }
        .stdin_control_payload()
        .unwrap();
        let mut custom_child = std::process::Command::new("sh")
            .args(["-c", &harness, "agd-test", "1"])
            .env("HTTP_PROXY", "http://polluted:8080")
            .env("AGY_LLM_GATEWAY_PROXY_URL", "http://bad:9999")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        {
            let mut stdin = custom_child.stdin.take().unwrap();
            stdin.write_all(&custom_payload).unwrap();
            stdin.write_all(b"second-line-callback\n").unwrap();
        }
        let out2 = custom_child.wait_with_output().unwrap();
        assert!(
            out2.status.success(),
            "custom sh failed: {}",
            String::from_utf8_lossy(&out2.stderr)
        );
        let custom_json: serde_json::Value = serde_json::from_slice(&out2.stdout).unwrap();
        assert_eq!(custom_json["HTTP_PROXY"], custom_url);
        assert_eq!(custom_json["HTTPS_PROXY"], custom_url);
        assert_eq!(custom_json["ALL_PROXY"], custom_url);
        assert!(custom_json["AGY_LLM_GATEWAY_PROXY_URL"].is_null());
        assert_eq!(
            custom_json["NO_PROXY"],
            "127.0.0.1,localhost,::1,.localhost,*.corp.local"
        );
        assert_eq!(custom_json["stdin"], "second-line-callback\n");
    }
}
