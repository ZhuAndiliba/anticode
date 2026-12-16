use crate::ssh;
use std::{
    fs::{self, OpenOptions},
    io::Write,
    path::{Path, PathBuf},
    sync::{Mutex, OnceLock},
    time::{SystemTime, UNIX_EPOCH},
};

const MAX_LOG_BYTES: u64 = 2 * 1024 * 1024;

static LOG_PATH: OnceLock<PathBuf> = OnceLock::new();
static LOG_LOCK: Mutex<()> = Mutex::new(());

#[cfg(windows)]
static WIN_LOG_PATH_WIDE: OnceLock<Vec<u16>> = OnceLock::new();

pub fn init() {
    let path = resolve_log_path();
    if let Some(parent) = path.parent() {
        let _ = fs::create_dir_all(parent);
    }
    rotate_if_needed(&path);
    let _ = LOG_PATH.set(path.clone());

    #[cfg(windows)]
    {
        let mut wide: Vec<u16> = path.as_os_str().to_string_lossy().encode_utf16().collect();
        wide.push(0);
        let _ = WIN_LOG_PATH_WIDE.set(wide);
        windows_crash::install();
    }

    install_panic_hook();

    let exe = std::env::current_exe()
        .map(|p| p.display().to_string())
        .unwrap_or_else(|_| "<unknown>".to_owned());
    info(&format!(
        "=== Antigravity Desktop v{} starting (os={} arch={} pid={} exe={} log={}) ===",
        env!("CARGO_PKG_VERSION"),
        std::env::consts::OS,
        std::env::consts::ARCH,
        std::process::id(),
        exe,
        path.display()
    ));
}

pub fn log_path() -> Option<PathBuf> {
    LOG_PATH.get().cloned()
}

pub fn info(message: &str) {
    write_line("INFO", message);
}

pub fn error(message: &str) {
    write_line("ERROR", message);
}

fn resolve_log_path() -> PathBuf {
    if let Ok(dir) = ssh::SshStore::default_app_config_dir() {
        return dir.join("app.log");
    }
    std::env::temp_dir().join("antigravity-desktop.log")
}

fn rotate_if_needed(path: &Path) {
    if let Ok(meta) = fs::metadata(path)
        && meta.len() >= MAX_LOG_BYTES
    {
        let backup = path.with_extension("log.old");
        let _ = fs::remove_file(&backup);
        let _ = fs::rename(path, &backup);
    }
}

fn write_line(level: &str, message: &str) {
    let Some(path) = LOG_PATH.get() else {
        return;
    };
    let clean = message.replace('\r', " ").replace('\n', " | ");
    let line = format!("[{}] [{}] {}\n", format_utc_timestamp(), level, clean);
    let _guard = LOG_LOCK.lock().unwrap_or_else(|err| err.into_inner());
    if let Ok(mut file) = OpenOptions::new().create(true).append(true).open(path) {
        let _ = file.write_all(line.as_bytes());
        let _ = file.flush();
    }
}

fn write_crash_report(report: &str) {
    let _guard = LOG_LOCK.lock().unwrap_or_else(|err| err.into_inner());
    if let Some(path) = LOG_PATH.get() {
        if let Ok(mut file) = OpenOptions::new().create(true).append(true).open(path) {
            let _ = file.write_all(report.as_bytes());
            let _ = file.flush();
        }
        if let Some(dir) = path.parent() {
            let crash_copy = dir.join("crash.log");
            if let Ok(mut file) = OpenOptions::new()
                .create(true)
                .append(true)
                .open(crash_copy)
            {
                let _ = file.write_all(report.as_bytes());
                let _ = file.flush();
            }
        }
    }
    if let Ok(exe) = std::env::current_exe()
        && let Some(exe_dir) = exe.parent()
    {
        let sidecar = exe_dir.join("antigravity-desktop-crash.log");
        if let Ok(mut file) = OpenOptions::new().create(true).append(true).open(sidecar) {
            let _ = file.write_all(report.as_bytes());
            let _ = file.flush();
        }
    }
}

fn install_panic_hook() {
    let previous = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |panic_info| {
        let thread = std::thread::current();
        let thread_name = thread.name().unwrap_or("<unnamed>");
        let location = panic_info
            .location()
            .map(|loc| format!("{}:{}:{}", loc.file(), loc.line(), loc.column()))
            .unwrap_or_else(|| "<unknown>".to_owned());
        let payload = if let Some(s) = panic_info.payload().downcast_ref::<&str>() {
            (*s).to_owned()
        } else if let Some(s) = panic_info.payload().downcast_ref::<String>() {
            s.clone()
        } else {
            "<non-string panic payload>".to_owned()
        };
        let backtrace = std::backtrace::Backtrace::force_capture();
        let report = format!(
            "[{}] [PANIC] thread='{}' at {}: {}\nBacktrace:\n{}\n",
            format_utc_timestamp(),
            thread_name,
            location,
            payload,
            backtrace
        );
        write_crash_report(&report);
        previous(panic_info);
    }));
}

pub fn now_utc_iso8601() -> String {
    format_utc_timestamp()
}

fn format_utc_timestamp() -> String {
    let dur = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default();
    format_unix_millis(dur.as_secs(), dur.subsec_millis())
}

fn format_unix_millis(secs: u64, millis: u32) -> String {
    let days = (secs / 86_400) as i64;
    let sod = secs % 86_400;
    let hour = sod / 3_600;
    let min = (sod % 3_600) / 60;
    let sec = sod % 60;

    // Howard Hinnant's civil-from-days conversion (proleptic Gregorian calendar).
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = y + i64::from(month <= 2);

    format!("{year:04}-{month:02}-{day:02}T{hour:02}:{min:02}:{sec:02}.{millis:03}Z")
}

#[cfg(windows)]
mod windows_crash {
    use super::WIN_LOG_PATH_WIDE;
    use std::ffi::c_void;

    const EXCEPTION_CONTINUE_SEARCH: i32 = 0;
    const FILE_APPEND_DATA: u32 = 0x0000_0004;
    const FILE_SHARE_READ: u32 = 0x0000_0001;
    const FILE_SHARE_WRITE: u32 = 0x0000_0002;
    const OPEN_ALWAYS: u32 = 4;
    const FILE_ATTRIBUTE_NORMAL: u32 = 0x0000_0080;
    const INVALID_HANDLE_VALUE: *mut c_void = (-1isize) as *mut c_void;

    #[repr(C)]
    struct ExceptionRecord {
        exception_code: u32,
        exception_flags: u32,
        exception_record: *mut ExceptionRecord,
        exception_address: *mut c_void,
        number_parameters: u32,
        exception_information: [usize; 15],
    }

    #[repr(C)]
    struct ExceptionPointers {
        exception_record: *mut ExceptionRecord,
        context_record: *mut c_void,
    }

    type UnhandledExceptionFilter = unsafe extern "system" fn(*mut ExceptionPointers) -> i32;

    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn SetUnhandledExceptionFilter(filter: Option<UnhandledExceptionFilter>) -> *mut c_void;
        fn SetThreadStackGuarantee(stack_size_in_bytes: *mut u32) -> i32;
        fn GetModuleHandleW(module_name: *const u16) -> *mut c_void;
        fn CreateFileW(
            file_name: *const u16,
            desired_access: u32,
            share_mode: u32,
            security_attributes: *mut c_void,
            creation_disposition: u32,
            flags_and_attributes: u32,
            template_file: *mut c_void,
        ) -> *mut c_void;
        fn WriteFile(
            file: *mut c_void,
            buffer: *const u8,
            bytes_to_write: u32,
            bytes_written: *mut u32,
            overlapped: *mut c_void,
        ) -> i32;
        fn CloseHandle(handle: *mut c_void) -> i32;
    }

    pub fn install() {
        unsafe {
            let mut guarantee: u32 = 64 * 1024;
            let _ = SetThreadStackGuarantee(&mut guarantee);
            let _ = SetUnhandledExceptionFilter(Some(unhandled_exception_filter));
        }
    }

    struct StackBuf {
        data: [u8; 512],
        len: usize,
    }

    impl StackBuf {
        fn new() -> Self {
            Self {
                data: [0; 512],
                len: 0,
            }
        }

        fn push_bytes(&mut self, bytes: &[u8]) {
            let avail = self.data.len().saturating_sub(self.len);
            let n = bytes.len().min(avail);
            self.data[self.len..self.len + n].copy_from_slice(&bytes[..n]);
            self.len += n;
        }

        fn push_hex_u32(&mut self, val: u32) {
            self.push_bytes(b"0x");
            const HEX: &[u8; 16] = b"0123456789ABCDEF";
            let mut tmp = [0u8; 8];
            for (i, slot) in tmp.iter_mut().enumerate() {
                let shift = (7 - i) * 4;
                *slot = HEX[((val >> shift) & 0xF) as usize];
            }
            self.push_bytes(&tmp);
        }

        fn push_hex_usize(&mut self, val: usize) {
            self.push_bytes(b"0x");
            const HEX: &[u8; 16] = b"0123456789ABCDEF";
            let nibbles = core::mem::size_of::<usize>() * 2;
            let mut tmp = [0u8; 16];
            for (i, slot) in tmp[..nibbles].iter_mut().enumerate() {
                let shift = (nibbles - 1 - i) * 4;
                *slot = HEX[((val >> shift) & 0xF) as usize];
            }
            self.push_bytes(&tmp[..nibbles]);
        }
    }

    unsafe extern "system" fn unhandled_exception_filter(info: *mut ExceptionPointers) -> i32 {
        let Some(wide_path) = WIN_LOG_PATH_WIDE.get() else {
            return EXCEPTION_CONTINUE_SEARCH;
        };
        let (code, addr) = if !info.is_null() {
            let rec = unsafe { (*info).exception_record };
            if !rec.is_null() {
                unsafe { ((*rec).exception_code, (*rec).exception_address as usize) }
            } else {
                (0, 0)
            }
        } else {
            (0, 0)
        };
        let base = unsafe { GetModuleHandleW(core::ptr::null()) as usize };
        let rva = addr.saturating_sub(base);

        let mut buf = StackBuf::new();
        buf.push_bytes(b"[SEH_CRASH] code=");
        buf.push_hex_u32(code);
        buf.push_bytes(b" addr=");
        buf.push_hex_usize(addr);
        buf.push_bytes(b" base=");
        buf.push_hex_usize(base);
        buf.push_bytes(b" rva=");
        buf.push_hex_usize(rva);
        buf.push_bytes(b"\n");

        unsafe {
            let handle = CreateFileW(
                wide_path.as_ptr(),
                FILE_APPEND_DATA,
                FILE_SHARE_READ | FILE_SHARE_WRITE,
                core::ptr::null_mut(),
                OPEN_ALWAYS,
                FILE_ATTRIBUTE_NORMAL,
                core::ptr::null_mut(),
            );
            if handle != INVALID_HANDLE_VALUE && !handle.is_null() {
                let mut written: u32 = 0;
                let _ = WriteFile(
                    handle,
                    buf.data.as_ptr(),
                    buf.len as u32,
                    &mut written,
                    core::ptr::null_mut(),
                );
                let _ = CloseHandle(handle);
            }
        }
        EXCEPTION_CONTINUE_SEARCH
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn formats_unix_epoch_and_known_date() {
        assert_eq!(format_unix_millis(0, 5), "1970-01-01T00:00:00.005Z");
        // 2026-12-15T04:30:00Z = 1797309000
        assert_eq!(
            format_unix_millis(1_797_309_000, 123),
            "2026-12-15T04:30:00.123Z"
        );
    }
}
