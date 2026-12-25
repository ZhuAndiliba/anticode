use anticode::logging;
use serde::Serialize;
use std::{
    collections::BTreeMap,
    path::{Component, Path, PathBuf},
    process::Stdio,
    time::Duration,
};
use tauri::{AppHandle, Manager, UserAttentionType};
use tokio::process::Command;

pub type CommandResult<T> = std::result::Result<T, String>;

pub const CLICK_EVENT_NAME: &str = "desktop-notification-clicked";
pub const MAIN_TRAY_ID: &str = "main-tray";

const DEFAULT_APP_NAME: &str = "AntiCode";
const DEFAULT_NOTIFICATION_ID: &str = "anticode-notification";
const MAX_TITLE_CHARS: usize = 120;
const MAX_BODY_CHARS: usize = 500;
const MAX_ID_CHARS: usize = 128;
const MAX_SOUND_NAME_LEN: usize = 128;
const NOTIFICATION_COMMAND_TIMEOUT: Duration = Duration::from_secs(5);
#[allow(dead_code)]
const MACOS_AUTH_PROMPT_TIMEOUT: Duration = Duration::from_secs(60);

#[allow(dead_code)]
const OSASCRIPT_NOTIFY_SCRIPT: &str =
    "on run argv\n  display notification (item 2 of argv) with title (item 1 of argv)\nend run";

#[allow(dead_code)]
pub const WINDOWS_SYSTEM_SOUNDS: &[&str] =
    &["Asterisk", "Beep", "Exclamation", "Hand", "Question"];

#[allow(dead_code)]
const WINDOWS_TOAST_SCRIPT: &str = r#"$ErrorActionPreference = 'Stop'
$title = [string]$env:ANTICODE_NOTIFY_TITLE
$body = [string]$env:ANTICODE_NOTIFY_BODY
$tag = [string]$env:ANTICODE_NOTIFY_TAG
[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null
[Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime] | Out-Null
$xml = New-Object Windows.Data.Xml.Dom.XmlDocument
$xml.LoadXml('<toast><visual><binding template="ToastGeneric"><text/><text/></binding></visual><audio silent="true"/></toast>')
$nodes = $xml.GetElementsByTagName('text')
if ($nodes.Count -ge 1) { [void]$nodes.Item(0).AppendChild($xml.CreateTextNode($title)) }
if ($nodes.Count -ge 2) { [void]$nodes.Item(1).AppendChild($xml.CreateTextNode($body)) }
$toast = [Windows.UI.Notifications.ToastNotification]::new($xml)
if ($tag) { $toast.Tag = $tag }
try {
  [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('com.zhuandiliba.anticode').Show($toast)
} catch {
  [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\WindowsPowerShell\v1.0\powershell.exe').Show($toast)
}
"#;

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NotificationClickPayload {
    pub id: String,
    pub host: Option<String>,
    pub project_path: Option<String>,
    pub cascade_id: Option<String>,
}

/// Initializes platform-native notification hooks (e.g. macOS delegate in bundled `.app` builds).
/// When `request_auth_if_enabled` is true on a bundled macOS app, proactively requests notification
/// authorization if status is `NotDetermined` so AntiCode registers in System Settings → Notifications.
/// Safe no-op in unbundled `cargo tauri dev` runs and on platforms without a startup hook.
pub fn init_native_notifications(app: &AppHandle, request_auth_if_enabled: bool) {
    #[cfg(target_os = "macos")]
    {
        macos_native::init_if_bundled(app, request_auth_if_enabled);
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (app, request_auth_if_enabled);
    }
}

pub fn format_tray_tooltip(awaiting_count: u32, unread_count: u32, running_count: u32) -> String {
    if awaiting_count > 0 {
        format!("{DEFAULT_APP_NAME} · {awaiting_count} 项等待审批")
    } else if unread_count > 0 {
        format!("{DEFAULT_APP_NAME} · {unread_count} 条未读")
    } else if running_count > 0 {
        format!("{DEFAULT_APP_NAME} · {running_count} 个运行中")
    } else {
        DEFAULT_APP_NAME.to_owned()
    }
}

pub fn sanitize_notification_text(raw: &str, max_chars: usize) -> String {
    let mut cleaned = String::with_capacity(raw.len().min(max_chars));
    let mut prev_space = true;
    let mut count = 0usize;
    for ch in raw.chars() {
        if ch == '\0' {
            continue;
        }
        let mapped = if ch == '\r' || ch == '\n' || ch == '\t' {
            ' '
        } else if ch.is_control() {
            continue;
        } else {
            ch
        };
        if mapped.is_whitespace() {
            if prev_space {
                continue;
            }
            if count >= max_chars {
                break;
            }
            cleaned.push(' ');
            prev_space = true;
            count += 1;
        } else {
            if count >= max_chars {
                break;
            }
            cleaned.push(mapped);
            prev_space = false;
            count += 1;
        }
    }
    cleaned.trim_end().to_owned()
}

pub fn sanitize_notification_id(raw: &str) -> String {
    let cleaned: String = raw
        .trim()
        .chars()
        .filter(|&c| c != '\0' && !c.is_control())
        .take(MAX_ID_CHARS)
        .collect();
    if cleaned.is_empty() {
        DEFAULT_NOTIFICATION_ID.to_owned()
    } else {
        cleaned
    }
}

fn sanitize_optional_field(raw: Option<String>) -> Option<String> {
    raw.and_then(|value| {
        let cleaned: String = value
            .trim()
            .chars()
            .filter(|&c| c != '\0' && !c.is_control())
            .collect();
        (!cleaned.is_empty()).then_some(cleaned)
    })
}

pub fn is_valid_sound_name(name: &str) -> bool {
    if name.is_empty()
        || name.len() > MAX_SOUND_NAME_LEN
        || name.starts_with('.')
        || name.contains("..")
        || name.contains('/')
        || name.contains('\\')
        || name.chars().any(|c| c == '\0' || c.is_control())
    {
        return false;
    }
    let mut components = Path::new(name).components();
    matches!(components.next(), Some(Component::Normal(_))) && components.next().is_none()
}

pub fn parse_system_sound_name(sound: &str) -> Option<String> {
    let trimmed = sound.trim();
    if trimmed.is_empty() || trimmed.eq_ignore_ascii_case("none") {
        return None;
    }
    let prefix = "system:";
    if trimmed.len() <= prefix.len() || !trimmed[..prefix.len()].eq_ignore_ascii_case(prefix) {
        return None;
    }
    let name = trimmed[prefix.len()..].trim();
    is_valid_sound_name(name).then(|| name.to_owned())
}

#[allow(dead_code)]
fn collect_sound_files_in_dirs(dirs: &[PathBuf], allowed_exts: &[&str]) -> BTreeMap<String, PathBuf> {
    let mut sounds = BTreeMap::new();
    for dir in dirs {
        let Ok(entries) = std::fs::read_dir(dir) else {
            continue;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            let Ok(meta) = std::fs::metadata(&path) else {
                continue;
            };
            if !meta.is_file() {
                continue;
            }
            let Some(ext) = path.extension().and_then(|s| s.to_str()) else {
                continue;
            };
            if !allowed_exts.iter().any(|allowed| ext.eq_ignore_ascii_case(allowed)) {
                continue;
            }
            let Some(stem) = path.file_stem().and_then(|s| s.to_str()) else {
                continue;
            };
            if !is_valid_sound_name(stem) {
                continue;
            }
            sounds.entry(stem.to_owned()).or_insert(path);
        }
    }
    sounds
}

#[allow(dead_code)]
fn sorted_sound_names(map: &BTreeMap<String, PathBuf>) -> Vec<String> {
    let mut names: Vec<String> = map.keys().cloned().collect();
    names.sort_by(|a, b| {
        a.to_ascii_lowercase()
            .cmp(&b.to_ascii_lowercase())
            .then_with(|| a.cmp(b))
    });
    names
}

#[allow(dead_code)]
pub fn build_osascript_notify_args(title: &str, body: &str) -> Vec<String> {
    let safe_title = sanitize_notification_text(title, MAX_TITLE_CHARS);
    let safe_body = sanitize_notification_text(body, MAX_BODY_CHARS);
    vec![
        "-e".to_owned(),
        OSASCRIPT_NOTIFY_SCRIPT.to_owned(),
        "--".to_owned(),
        if safe_title.is_empty() {
            DEFAULT_APP_NAME.to_owned()
        } else {
            safe_title
        },
        safe_body,
    ]
}

#[allow(dead_code)]
pub fn build_notify_send_args(title: &str, body: &str) -> Vec<String> {
    let safe_title = sanitize_notification_text(title, MAX_TITLE_CHARS);
    let safe_body = sanitize_notification_text(body, MAX_BODY_CHARS);
    vec![
        format!("--app-name={DEFAULT_APP_NAME}"),
        "--".to_owned(),
        if safe_title.is_empty() {
            DEFAULT_APP_NAME.to_owned()
        } else {
            safe_title
        },
        safe_body,
    ]
}

#[allow(dead_code)]
pub fn windows_toast_tag(id: &str) -> String {
    let mut hash: u64 = 0xcbf29ce484222325;
    for byte in id.as_bytes() {
        hash ^= u64::from(*byte);
        hash = hash.wrapping_mul(0x100000001b3);
    }
    format!("{hash:016x}")
}

#[allow(dead_code)]
pub fn build_windows_toast_script() -> &'static str {
    WINDOWS_TOAST_SCRIPT
}

#[allow(dead_code)]
pub fn windows_system_sound_script(name: &str) -> Option<&'static str> {
    match name {
        "Asterisk" => Some("[System.Media.SystemSounds]::Asterisk.Play(); Start-Sleep -Milliseconds 900"),
        "Beep" => Some("[System.Media.SystemSounds]::Beep.Play(); Start-Sleep -Milliseconds 900"),
        "Exclamation" => Some("[System.Media.SystemSounds]::Exclamation.Play(); Start-Sleep -Milliseconds 900"),
        "Hand" => Some("[System.Media.SystemSounds]::Hand.Play(); Start-Sleep -Milliseconds 900"),
        "Question" => Some("[System.Media.SystemSounds]::Question.Play(); Start-Sleep -Milliseconds 900"),
        _ => None,
    }
}

#[allow(dead_code)]
fn hidden_async_command(program: &str) -> Command {
    #[allow(unused_mut)]
    let mut cmd = Command::new(program);
    #[cfg(windows)]
    {
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    cmd.stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    cmd
}

#[cfg(target_os = "macos")]
fn macos_sound_dirs() -> Vec<PathBuf> {
    let mut dirs = Vec::with_capacity(2);
    if let Some(home) = std::env::var_os("HOME") {
        dirs.push(PathBuf::from(home).join("Library/Sounds"));
    }
    dirs.push(PathBuf::from("/System/Library/Sounds"));
    dirs
}

#[cfg(target_os = "macos")]
const MACOS_SOUND_EXTS: &[&str] = &["aiff", "wav", "caf", "m4a", "mp3"];

#[cfg(target_os = "linux")]
fn linux_sound_dirs() -> Vec<PathBuf> {
    let mut dirs = Vec::with_capacity(3);
    if let Some(home) = std::env::var_os("HOME") {
        dirs.push(PathBuf::from(home).join(".local/share/sounds"));
    }
    dirs.push(PathBuf::from("/usr/share/sounds/freedesktop/stereo"));
    dirs.push(PathBuf::from("/usr/share/sounds/gnome/default/alerts"));
    dirs
}

#[cfg(target_os = "linux")]
const LINUX_SOUND_EXTS: &[&str] = &["oga", "ogg", "wav", "flac", "mp3"];

#[cfg(target_os = "macos")]
async fn send_macos_osascript_notification(title: &str, body: &str) -> bool {
    let args = build_osascript_notify_args(title, body);
    let mut cmd = Command::new("/usr/bin/osascript");
    cmd.args(&args)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped());
    match tokio::time::timeout(NOTIFICATION_COMMAND_TIMEOUT, cmd.output()).await {
        Ok(Ok(output)) if output.status.success() => true,
        Ok(Ok(output)) => {
            let stderr = String::from_utf8_lossy(&output.stderr);
            logging::error(&format!(
                "osascript notification exited with {}: {}",
                output.status,
                stderr.trim()
            ));
            false
        }
        Ok(Err(err)) => {
            logging::error(&format!("failed to invoke osascript notification: {err}"));
            false
        }
        Err(_) => {
            logging::error("osascript notification timed out");
            false
        }
    }
}

#[cfg(target_os = "windows")]
async fn send_windows_toast_notification(id: &str, title: &str, body: &str) -> bool {
    let safe_title = sanitize_notification_text(title, MAX_TITLE_CHARS);
    let safe_body = sanitize_notification_text(body, MAX_BODY_CHARS);
    let tag = windows_toast_tag(id);
    let mut cmd = hidden_async_command("powershell");
    cmd.args([
        "-NoProfile",
        "-NonInteractive",
        "-WindowStyle",
        "Hidden",
        "-Command",
        build_windows_toast_script(),
    ])
    .env(
        "ANTICODE_NOTIFY_TITLE",
        if safe_title.is_empty() {
            DEFAULT_APP_NAME
        } else {
            &safe_title
        },
    )
    .env("ANTICODE_NOTIFY_BODY", &safe_body)
    .env("ANTICODE_NOTIFY_TAG", &tag)
    .stderr(Stdio::piped());

    match tokio::time::timeout(NOTIFICATION_COMMAND_TIMEOUT, cmd.output()).await {
        Ok(Ok(output)) if output.status.success() => true,
        Ok(Ok(output)) => {
            let stderr = String::from_utf8_lossy(&output.stderr);
            logging::error(&format!(
                "windows toast notification exited with {}: {}",
                output.status,
                stderr.trim()
            ));
            false
        }
        Ok(Err(err)) => {
            logging::error(&format!("failed to invoke windows toast notification: {err}"));
            false
        }
        Err(_) => {
            logging::error("windows toast notification timed out");
            false
        }
    }
}

#[cfg(target_os = "linux")]
async fn send_linux_notify_send(title: &str, body: &str) -> bool {
    let args = build_notify_send_args(title, body);
    let mut cmd = Command::new("notify-send");
    cmd.args(&args)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped());
    match tokio::time::timeout(NOTIFICATION_COMMAND_TIMEOUT, cmd.output()).await {
        Ok(Ok(output)) if output.status.success() => true,
        Ok(Ok(output)) => {
            let stderr = String::from_utf8_lossy(&output.stderr);
            logging::error(&format!(
                "notify-send exited with {}: {}",
                output.status,
                stderr.trim()
            ));
            false
        }
        Ok(Err(err)) => {
            logging::error(&format!("failed to invoke notify-send: {err}"));
            false
        }
        Err(_) => {
            logging::error("notify-send timed out");
            false
        }
    }
}

#[cfg(target_os = "macos")]
mod macos_native {
    use super::{
        CLICK_EVENT_NAME, DEFAULT_APP_NAME, MACOS_AUTH_PROMPT_TIMEOUT, MAX_BODY_CHARS,
        MAX_TITLE_CHARS, NOTIFICATION_COMMAND_TIMEOUT, NotificationClickPayload,
        sanitize_notification_id, sanitize_notification_text,
    };
    use anticode::logging;
    use block2::{Block, RcBlock};
    use objc2::{
        ClassType, define_class, exception, msg_send,
        rc::{Retained, autoreleasepool},
        runtime::{AnyClass, AnyObject, Bool, NSObject},
    };
    use objc2_foundation::{NSBundle, NSDictionary, NSError, NSMutableDictionary, NSProcessInfo, NSString};
    use std::{
        panic::AssertUnwindSafe,
        ptr,
        sync::{Mutex, OnceLock},
    };
    use tauri::{AppHandle, Emitter};
    use tokio::sync::oneshot;

    #[link(name = "UserNotifications", kind = "framework")]
    unsafe extern "C" {}

    const UN_AUTH_OPTION_BADGE: usize = 1 << 0;
    const UN_AUTH_OPTION_SOUND: usize = 1 << 1;
    const UN_AUTH_OPTION_ALERT: usize = 1 << 2;

    const UN_AUTH_STATUS_NOT_DETERMINED: isize = 0;
    const UN_AUTH_STATUS_DENIED: isize = 1;
    const UN_AUTH_STATUS_AUTHORIZED: isize = 2;
    const UN_AUTH_STATUS_PROVISIONAL: isize = 3;
    const UN_AUTH_STATUS_EPHEMERAL: isize = 4;

    const UN_PRESENTATION_ALERT: usize = 1 << 2;
    const UN_PRESENTATION_LIST: usize = 1 << 3;
    const UN_PRESENTATION_BANNER: usize = 1 << 4;

    const UN_DISMISS_ACTION_ID: &str = "com.apple.UNNotificationDismissActionIdentifier";

    #[derive(Clone, Copy, Debug, PartialEq, Eq)]
    pub(super) enum AuthStatus {
        NotDetermined,
        Denied,
        Authorized,
    }

    pub(super) fn classify_un_auth_status(raw: isize) -> AuthStatus {
        match raw {
            UN_AUTH_STATUS_AUTHORIZED
            | UN_AUTH_STATUS_PROVISIONAL
            | UN_AUTH_STATUS_EPHEMERAL => AuthStatus::Authorized,
            UN_AUTH_STATUS_DENIED => AuthStatus::Denied,
            UN_AUTH_STATUS_NOT_DETERMINED => AuthStatus::NotDetermined,
            _ => AuthStatus::NotDetermined,
        }
    }

    pub(super) fn format_un_error(desc: &str) -> String {
        if desc.contains("UNErrorDomain error 1") || desc.contains("not allowed") {
            format!(
                "{desc} (macOS usernoted rejected this .app bundle; ensure it has a bundle-level codesign with bound Info.plist, e.g. `codesign --force --deep --sign -`)"
            )
        } else {
            desc.to_owned()
        }
    }

    struct DelegateHolder(Retained<NotificationCenterDelegate>);

    // SAFETY: The ObjC delegate object has no mutable Rust state and is retained purely
    // so UNUserNotificationCenter's weak delegate reference remains valid for process lifetime.
    unsafe impl Send for DelegateHolder {}
    unsafe impl Sync for DelegateHolder {}

    static APP_HANDLE: OnceLock<AppHandle> = OnceLock::new();
    static DELEGATE: OnceLock<DelegateHolder> = OnceLock::new();

    define_class!(
        #[unsafe(super(NSObject))]
        #[name = "AntiCodeNotificationCenterDelegate"]
        struct NotificationCenterDelegate;

        impl NotificationCenterDelegate {
            #[unsafe(method(userNotificationCenter:willPresentNotification:withCompletionHandler:))]
            fn will_present_notification(
                &self,
                _center: &AnyObject,
                _notification: &AnyObject,
                completion_handler: &Block<dyn Fn(usize)>,
            ) {
                completion_handler.call((presentation_options_silent_banner(),));
            }

            #[unsafe(method(userNotificationCenter:didReceiveNotificationResponse:withCompletionHandler:))]
            fn did_receive_notification_response(
                &self,
                _center: &AnyObject,
                response: &AnyObject,
                completion_handler: &Block<dyn Fn()>,
            ) {
                handle_notification_response(response);
                completion_handler.call(());
            }
        }
    );

    impl NotificationCenterDelegate {
        fn new() -> Retained<Self> {
            // SAFETY: NSObject's `new` initializes a fresh subclass instance with no ivars.
            unsafe { msg_send![Self::class(), new] }
        }
    }

    pub enum NativeSendOutcome {
        Sent,
        Denied,
        Unavailable(String),
    }

    pub fn is_bundled_macos_app() -> bool {
        autoreleasepool(|_| {
            let bundle = NSBundle::mainBundle();
            let has_id = bundle
                .bundleIdentifier()
                .map(|id| !id.to_string().trim().is_empty())
                .unwrap_or(false);
            if !has_id {
                return false;
            }
            let path = bundle.bundlePath().to_string();
            path.trim_end_matches('/').ends_with(".app")
        })
    }

    fn presentation_options_silent_banner() -> usize {
        let version = NSProcessInfo::processInfo().operatingSystemVersion();
        if version.majorVersion >= 11 {
            UN_PRESENTATION_BANNER | UN_PRESENTATION_LIST
        } else {
            UN_PRESENTATION_ALERT
        }
    }

    #[cfg(test)]
    pub(super) fn verify_delegate_selectors_for_test() -> (bool, bool) {
        use objc2::sel;
        let delegate = NotificationCenterDelegate::new();
        let responds_will_present: Bool = unsafe {
            msg_send![
                &*delegate,
                respondsToSelector: sel!(userNotificationCenter:willPresentNotification:withCompletionHandler:)
            ]
        };
        let responds_did_receive: Bool = unsafe {
            msg_send![
                &*delegate,
                respondsToSelector: sel!(userNotificationCenter:didReceiveNotificationResponse:withCompletionHandler:)
            ]
        };
        (
            responds_will_present.as_bool(),
            responds_did_receive.as_bool(),
        )
    }

    #[cfg(test)]
    pub(super) fn presentation_options_for_test() -> usize {
        presentation_options_silent_banner()
    }

    fn current_notification_center() -> Result<Retained<AnyObject>, String> {
        let cls = AnyClass::get(c"UNUserNotificationCenter")
            .ok_or_else(|| "UNUserNotificationCenter class unavailable".to_owned())?;
        exception::catch(AssertUnwindSafe(|| {
            // SAFETY: Class method returning shared UNUserNotificationCenter instance.
            let center: Option<Retained<AnyObject>> =
                unsafe { msg_send![cls, currentNotificationCenter] };
            center
        }))
        .map_err(|exc| match exc {
            Some(e) => format!("UNUserNotificationCenter threw Objective-C exception: {e}"),
            None => "UNUserNotificationCenter threw unknown Objective-C exception".to_owned(),
        })?
        .ok_or_else(|| "UNUserNotificationCenter.currentNotificationCenter returned nil".to_owned())
    }

    fn ensure_delegate_installed(app: &AppHandle) -> Result<(), String> {
        let _ = APP_HANDLE.set(app.clone());
        autoreleasepool(|_| {
            let center = current_notification_center()?;
            let holder = DELEGATE.get_or_init(|| DelegateHolder(NotificationCenterDelegate::new()));
            let delegate_ref: &NotificationCenterDelegate = &holder.0;
            exception::catch(AssertUnwindSafe(|| {
                // SAFETY: Setting weak delegate on UNUserNotificationCenter.
                unsafe {
                    let _: () = msg_send![&*center, setDelegate: delegate_ref];
                }
            }))
            .map_err(|exc| match exc {
                Some(e) => format!("setDelegate threw Objective-C exception: {e}"),
                None => "setDelegate threw unknown Objective-C exception".to_owned(),
            })
        })
    }

    pub fn init_if_bundled(app: &AppHandle, request_auth_if_enabled: bool) {
        if !is_bundled_macos_app() {
            return;
        }
        if let Err(err) = ensure_delegate_installed(app) {
            logging::error(&format!(
                "failed to initialize macOS UNUserNotificationCenter delegate: {err}"
            ));
            return;
        }
        if !request_auth_if_enabled {
            return;
        }
        // Delay slightly so the main window finishes initial launch before showing
        // macOS's first-time notification permission prompt (only when NotDetermined).
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(std::time::Duration::from_millis(900)).await;
            let status_rx = match get_authorization_status_async() {
                Ok(rx) => rx,
                Err(err) => {
                    logging::info(&format!(
                        "macOS notification status probe unavailable at startup: {err}"
                    ));
                    return;
                }
            };
            let Ok(Ok(status)) =
                tokio::time::timeout(NOTIFICATION_COMMAND_TIMEOUT, status_rx).await
            else {
                return;
            };
            if status != AuthStatus::NotDetermined {
                return;
            }
            let auth_rx = match request_authorization_async() {
                Ok(rx) => rx,
                Err(err) => {
                    logging::info(&format!(
                        "macOS notification startup authorization unavailable: {err}"
                    ));
                    return;
                }
            };
            match tokio::time::timeout(MACOS_AUTH_PROMPT_TIMEOUT, auth_rx).await {
                Ok(Ok(Ok(true))) => {
                    logging::info("macOS notification authorization granted");
                }
                Ok(Ok(Ok(false))) => {
                    logging::info(
                        "macOS notification authorization not granted; enable AntiCode in System Settings -> Notifications",
                    );
                }
                Ok(Ok(Err(err))) => {
                    logging::info(&format!(
                        "macOS notification startup authorization failed: {}",
                        format_un_error(&err)
                    ));
                }
                _ => {}
            }
        });
    }

    fn extract_string(dict: &NSDictionary<NSString, AnyObject>, key: &str) -> Option<String> {
        let ns_key = NSString::from_str(key);
        let obj = dict.objectForKey(&ns_key)?;
        let ns_str = obj.downcast::<NSString>().ok()?;
        let val = ns_str.to_string();
        (!val.is_empty()).then_some(val)
    }

    fn activate_macos_app() {
        if let Some(cls) = AnyClass::get(c"NSApplication") {
            let ns_app: Option<Retained<AnyObject>> = unsafe { msg_send![cls, sharedApplication] };
            if let Some(ns_app) = ns_app {
                unsafe {
                    let _: () = msg_send![&*ns_app, activateIgnoringOtherApps: Bool::YES];
                }
            }
        }
    }

    fn handle_notification_response(response: &AnyObject) {
        autoreleasepool(|_| {
            let action_id: Option<Retained<NSString>> = unsafe { msg_send![response, actionIdentifier] };
            if action_id
                .as_ref()
                .is_some_and(|s| s.to_string() == UN_DISMISS_ACTION_ID)
            {
                return;
            }

            let notification: Option<Retained<AnyObject>> =
                unsafe { msg_send![response, notification] };
            let request: Option<Retained<AnyObject>> = notification
                .as_ref()
                .and_then(|n| unsafe { msg_send![&**n, request] });
            let request_id = request
                .as_ref()
                .and_then(|r| {
                    let s: Option<Retained<NSString>> = unsafe { msg_send![&**r, identifier] };
                    s.map(|v| v.to_string())
                })
                .unwrap_or_default();
            let content: Option<Retained<AnyObject>> = request
                .as_ref()
                .and_then(|r| unsafe { msg_send![&**r, content] });
            let user_info: Option<Retained<NSDictionary<NSString, AnyObject>>> = content
                .as_ref()
                .and_then(|c| unsafe { msg_send![&**c, userInfo] });

            let id = user_info
                .as_deref()
                .and_then(|d| extract_string(d, "id"))
                .unwrap_or(request_id);
            let host = user_info.as_deref().and_then(|d| extract_string(d, "host"));
            let project_path = user_info
                .as_deref()
                .and_then(|d| extract_string(d, "projectPath"));
            let cascade_id = user_info
                .as_deref()
                .and_then(|d| extract_string(d, "cascadeId"));

            let Some(app) = APP_HANDLE.get() else {
                return;
            };

            let app_for_focus = app.clone();
            let _ = app.run_on_main_thread(move || {
                activate_macos_app();
                crate::show_main_window(&app_for_focus);
            });

            let payload = NotificationClickPayload {
                id,
                host,
                project_path,
                cascade_id,
            };
            if let Err(err) = app.emit(CLICK_EVENT_NAME, payload) {
                logging::error(&format!("failed to emit {CLICK_EVENT_NAME}: {err}"));
            }
        });
    }

    fn get_authorization_status_async() -> Result<oneshot::Receiver<AuthStatus>, String> {
        autoreleasepool(|_| {
            let center = current_notification_center()?;
            let (tx, rx) = oneshot::channel::<AuthStatus>();
            let tx_slot = Mutex::new(Some(tx));
            let block = RcBlock::new(move |settings: *mut AnyObject| {
                let status = if settings.is_null() {
                    AuthStatus::NotDetermined
                } else {
                    // SAFETY: UNUserNotificationCenter passes a valid UNNotificationSettings*.
                    let raw: isize = unsafe { msg_send![&*settings, authorizationStatus] };
                    classify_un_auth_status(raw)
                };
                if let Ok(mut guard) = tx_slot.lock()
                    && let Some(sender) = guard.take()
                {
                    let _ = sender.send(status);
                }
            });
            exception::catch(AssertUnwindSafe(|| {
                // SAFETY: Objective-C copies escaping completion handler blocks as needed.
                unsafe {
                    let _: () = msg_send![
                        &*center,
                        getNotificationSettingsWithCompletionHandler: &*block
                    ];
                }
            }))
            .map_err(|exc| match exc {
                Some(e) => format!("getNotificationSettingsWithCompletionHandler threw: {e}"),
                None => "getNotificationSettingsWithCompletionHandler threw unknown exception"
                    .to_owned(),
            })?;
            Ok(rx)
        })
    }

    fn request_authorization_async() -> Result<oneshot::Receiver<Result<bool, String>>, String> {
        autoreleasepool(|_| {
            let center = current_notification_center()?;
            let (tx, rx) = oneshot::channel::<Result<bool, String>>();
            let tx_slot = Mutex::new(Some(tx));
            let block = RcBlock::new(move |granted: Bool, error: *mut NSError| {
                let result = if !error.is_null() {
                    // SAFETY: Objective-C passes a valid NSError* when non-null.
                    let desc = unsafe { (&*error).localizedDescription().to_string() };
                    Err(desc)
                } else {
                    Ok(granted.as_bool())
                };
                if let Ok(mut guard) = tx_slot.lock()
                    && let Some(sender) = guard.take()
                {
                    let _ = sender.send(result);
                }
            });
            let options: usize = UN_AUTH_OPTION_ALERT | UN_AUTH_OPTION_BADGE | UN_AUTH_OPTION_SOUND;
            exception::catch(AssertUnwindSafe(|| {
                // SAFETY: Objective-C copies escaping completion handler blocks as needed.
                unsafe {
                    let _: () = msg_send![
                        &*center,
                        requestAuthorizationWithOptions: options,
                        completionHandler: &*block
                    ];
                }
            }))
            .map_err(|exc| match exc {
                Some(e) => format!("requestAuthorizationWithOptions threw: {e}"),
                None => "requestAuthorizationWithOptions threw unknown exception".to_owned(),
            })?;
            Ok(rx)
        })
    }

    fn add_notification_request_async(
        id: &str,
        title: &str,
        body: &str,
        host: Option<&str>,
        project_path: Option<&str>,
        cascade_id: Option<&str>,
    ) -> Result<oneshot::Receiver<Result<(), String>>, String> {
        autoreleasepool(|_| {
            let center = current_notification_center()?;
            let content_cls = AnyClass::get(c"UNMutableNotificationContent")
                .ok_or_else(|| "UNMutableNotificationContent class unavailable".to_owned())?;
            let request_cls = AnyClass::get(c"UNNotificationRequest")
                .ok_or_else(|| "UNNotificationRequest class unavailable".to_owned())?;

            let safe_id = sanitize_notification_id(id);
            let safe_title = sanitize_notification_text(title, MAX_TITLE_CHARS);
            let safe_body = sanitize_notification_text(body, MAX_BODY_CHARS);

            let (tx, rx) = oneshot::channel::<Result<(), String>>();
            let tx_slot = Mutex::new(Some(tx));
            let block = RcBlock::new(move |error: *mut NSError| {
                let result = if !error.is_null() {
                    // SAFETY: Objective-C passes a valid NSError* when non-null.
                    let desc = unsafe { (&*error).localizedDescription().to_string() };
                    Err(desc)
                } else {
                    Ok(())
                };
                if let Ok(mut guard) = tx_slot.lock()
                    && let Some(sender) = guard.take()
                {
                    let _ = sender.send(result);
                }
            });

            exception::catch(AssertUnwindSafe(|| {
                let content: Retained<AnyObject> = unsafe { msg_send![content_cls, new] };
                let ns_id = NSString::from_str(&safe_id);
                let ns_title = NSString::from_str(if safe_title.is_empty() {
                    DEFAULT_APP_NAME
                } else {
                    &safe_title
                });
                let ns_body = NSString::from_str(&safe_body);

                let user_info = NSMutableDictionary::<NSString, NSString>::new();
                user_info.insert(&*NSString::from_str("id"), &ns_id);
                if let Some(h) = host {
                    user_info.insert(&*NSString::from_str("host"), &NSString::from_str(h));
                }
                if let Some(p) = project_path {
                    user_info.insert(&*NSString::from_str("projectPath"), &NSString::from_str(p));
                }
                if let Some(c) = cascade_id {
                    user_info.insert(&*NSString::from_str("cascadeId"), &NSString::from_str(c));
                }

                let nil_obj: *const AnyObject = ptr::null();
                unsafe {
                    let _: () = msg_send![&*content, setTitle: &*ns_title];
                    let _: () = msg_send![&*content, setBody: &*ns_body];
                    // Explicitly silence native sound so it never overlaps with AntiCode's sound.
                    let _: () = msg_send![&*content, setSound: nil_obj];
                    let _: () = msg_send![&*content, setUserInfo: &*user_info];
                }

                let request: Retained<AnyObject> = unsafe {
                    msg_send![
                        request_cls,
                        requestWithIdentifier: &*ns_id,
                        content: &*content,
                        trigger: nil_obj
                    ]
                };
                unsafe {
                    let _: () = msg_send![
                        &*center,
                        addNotificationRequest: &*request,
                        withCompletionHandler: &*block
                    ];
                }
            }))
            .map_err(|exc| match exc {
                Some(e) => format!("addNotificationRequest threw: {e}"),
                None => "addNotificationRequest threw unknown exception".to_owned(),
            })?;
            Ok(rx)
        })
    }

    pub async fn send_notification(
        app: &AppHandle,
        id: &str,
        title: &str,
        body: &str,
        host: Option<&str>,
        project_path: Option<&str>,
        cascade_id: Option<&str>,
    ) -> NativeSendOutcome {
        if !is_bundled_macos_app() {
            return NativeSendOutcome::Unavailable("not running inside a .app bundle".to_owned());
        }
        if let Err(err) = ensure_delegate_installed(app) {
            return NativeSendOutcome::Unavailable(err);
        }

        let current_status = match get_authorization_status_async() {
            Ok(rx) => match tokio::time::timeout(NOTIFICATION_COMMAND_TIMEOUT, rx).await {
                Ok(Ok(status)) => status,
                _ => AuthStatus::NotDetermined,
            },
            Err(err) => return NativeSendOutcome::Unavailable(err),
        };

        match current_status {
            AuthStatus::Authorized => {}
            AuthStatus::Denied => {
                logging::info(
                    "macOS notification authorization is denied; enable AntiCode in System Settings -> Notifications",
                );
                return NativeSendOutcome::Denied;
            }
            AuthStatus::NotDetermined => {
                let auth_rx = match request_authorization_async() {
                    Ok(rx) => rx,
                    Err(err) => return NativeSendOutcome::Unavailable(err),
                };
                match tokio::time::timeout(MACOS_AUTH_PROMPT_TIMEOUT, auth_rx).await {
                    Ok(Ok(Ok(true))) => {}
                    Ok(Ok(Ok(false))) => {
                        logging::info(
                            "macOS notification authorization not granted by user; enable AntiCode in System Settings -> Notifications",
                        );
                        return NativeSendOutcome::Denied;
                    }
                    Ok(Ok(Err(err))) => {
                        return NativeSendOutcome::Unavailable(format_un_error(&err));
                    }
                    Ok(Err(_)) => {
                        return NativeSendOutcome::Unavailable(
                            "macOS authorization callback channel closed".to_owned(),
                        );
                    }
                    Err(_) => {
                        return NativeSendOutcome::Unavailable(
                            "macOS authorization request timed out".to_owned(),
                        );
                    }
                }
            }
        }

        let add_rx = match add_notification_request_async(
            id,
            title,
            body,
            host,
            project_path,
            cascade_id,
        ) {
            Ok(rx) => rx,
            Err(err) => return NativeSendOutcome::Unavailable(err),
        };
        match tokio::time::timeout(NOTIFICATION_COMMAND_TIMEOUT, add_rx).await {
            Ok(Ok(Ok(()))) => NativeSendOutcome::Sent,
            Ok(Ok(Err(err))) => NativeSendOutcome::Unavailable(format_un_error(&err)),
            Ok(Err(_)) => {
                NativeSendOutcome::Unavailable("macOS addNotificationRequest channel closed".to_owned())
            }
            Err(_) => {
                NativeSendOutcome::Unavailable("macOS addNotificationRequest timed out".to_owned())
            }
        }
    }
}

#[tauri::command]
pub async fn send_desktop_notification(
    app: AppHandle,
    id: String,
    title: String,
    body: String,
    host: Option<String>,
    project_path: Option<String>,
    cascade_id: Option<String>,
) -> CommandResult<bool> {
    let safe_id = sanitize_notification_id(&id);
    let safe_host = sanitize_optional_field(host);
    let safe_project_path = sanitize_optional_field(project_path);
    let safe_cascade_id = sanitize_optional_field(cascade_id);

    #[cfg(target_os = "macos")]
    {
        match macos_native::send_notification(
            &app,
            &safe_id,
            &title,
            &body,
            safe_host.as_deref(),
            safe_project_path.as_deref(),
            safe_cascade_id.as_deref(),
        )
        .await
        {
            macos_native::NativeSendOutcome::Sent => return Ok(true),
            macos_native::NativeSendOutcome::Denied => return Ok(false),
            macos_native::NativeSendOutcome::Unavailable(reason) => {
                logging::info(&format!(
                    "macOS native notifications unavailable ({reason}); falling back to osascript"
                ));
                return Ok(send_macos_osascript_notification(&title, &body).await);
            }
        }
    }

    #[cfg(target_os = "windows")]
    {
        let _ = (&app, &safe_host, &safe_project_path, &safe_cascade_id);
        return Ok(send_windows_toast_notification(&safe_id, &title, &body).await);
    }

    #[cfg(target_os = "linux")]
    {
        let _ = (&app, &safe_id, &safe_host, &safe_project_path, &safe_cascade_id);
        return Ok(send_linux_notify_send(&title, &body).await);
    }

    #[cfg(not(any(target_os = "macos", target_os = "windows", target_os = "linux")))]
    {
        let _ = (
            &app,
            &safe_id,
            &title,
            &body,
            &safe_host,
            &safe_project_path,
            &safe_cascade_id,
        );
        Ok(false)
    }
}

#[tauri::command]
pub async fn list_system_notification_sounds() -> CommandResult<Vec<String>> {
    #[cfg(target_os = "macos")]
    {
        let names = tokio::task::spawn_blocking(|| {
            let map = collect_sound_files_in_dirs(&macos_sound_dirs(), MACOS_SOUND_EXTS);
            sorted_sound_names(&map)
        })
        .await
        .map_err(|err| format!("failed to scan macOS sounds: {err}"))?;
        Ok(names)
    }

    #[cfg(target_os = "linux")]
    {
        let names = tokio::task::spawn_blocking(|| {
            let map = collect_sound_files_in_dirs(&linux_sound_dirs(), LINUX_SOUND_EXTS);
            sorted_sound_names(&map)
        })
        .await
        .map_err(|err| format!("failed to scan Linux sounds: {err}"))?;
        Ok(names)
    }

    #[cfg(target_os = "windows")]
    {
        Ok(WINDOWS_SYSTEM_SOUNDS.iter().map(|s| (*s).to_owned()).collect())
    }

    #[cfg(not(any(target_os = "macos", target_os = "windows", target_os = "linux")))]
    {
        Ok(Vec::new())
    }
}

#[tauri::command]
pub async fn play_notification_sound(sound: String) -> CommandResult<bool> {
    let Some(name) = parse_system_sound_name(&sound) else {
        return Ok(false);
    };

    #[cfg(target_os = "macos")]
    {
        let target = name.clone();
        let resolved = tokio::task::spawn_blocking(move || {
            let map = collect_sound_files_in_dirs(&macos_sound_dirs(), MACOS_SOUND_EXTS);
            map.get(&target).cloned()
        })
        .await
        .map_err(|err| format!("failed to resolve macOS sound: {err}"))?;
        let Some(path) = resolved else {
            return Ok(false);
        };
        let mut cmd = hidden_async_command("/usr/bin/afplay");
        cmd.arg(&path);
        match cmd.spawn() {
            Ok(mut child) => {
                tauri::async_runtime::spawn(async move {
                    let _ = child.wait().await;
                });
                Ok(true)
            }
            Err(err) => {
                logging::error(&format!("failed to spawn afplay: {err}"));
                Ok(false)
            }
        }
    }

    #[cfg(target_os = "linux")]
    {
        let target = name.clone();
        let resolved = tokio::task::spawn_blocking(move || {
            let map = collect_sound_files_in_dirs(&linux_sound_dirs(), LINUX_SOUND_EXTS);
            map.get(&target).cloned()
        })
        .await
        .map_err(|err| format!("failed to resolve Linux sound: {err}"))?;
        let Some(path) = resolved else {
            return Ok(false);
        };
        for player in ["paplay", "pw-play", "aplay"] {
            let mut cmd = hidden_async_command(player);
            cmd.arg(&path);
            if let Ok(mut child) = cmd.spawn() {
                tauri::async_runtime::spawn(async move {
                    let _ = child.wait().await;
                });
                return Ok(true);
            }
        }
        Ok(false)
    }

    #[cfg(target_os = "windows")]
    {
        let Some(script) = windows_system_sound_script(&name) else {
            return Ok(false);
        };
        let mut cmd = hidden_async_command("powershell");
        cmd.args([
            "-NoProfile",
            "-NonInteractive",
            "-WindowStyle",
            "Hidden",
            "-Command",
            script,
        ]);
        match cmd.spawn() {
            Ok(mut child) => {
                tauri::async_runtime::spawn(async move {
                    let _ = child.wait().await;
                });
                Ok(true)
            }
            Err(err) => {
                logging::error(&format!("failed to spawn Windows system sound player: {err}"));
                Ok(false)
            }
        }
    }

    #[cfg(not(any(target_os = "macos", target_os = "windows", target_os = "linux")))]
    {
        let _ = name;
        Ok(false)
    }
}

#[tauri::command]
pub async fn set_app_badge_count(app: AppHandle, count: u32) -> CommandResult<()> {
    if let Some(window) = app.get_webview_window("main") {
        let badge = if count == 0 { None } else { Some(i64::from(count)) };
        let _ = window.set_badge_count(badge);
    }
    Ok(())
}

#[tauri::command]
pub async fn request_window_attention(
    app: AppHandle,
    critical: Option<bool>,
) -> CommandResult<()> {
    if let Some(window) = app.get_webview_window("main") {
        let attention = if critical.unwrap_or(false) {
            UserAttentionType::Critical
        } else {
            UserAttentionType::Informational
        };
        let _ = window.request_user_attention(Some(attention));
    }
    Ok(())
}

#[tauri::command]
pub async fn is_main_window_focused(app: AppHandle) -> CommandResult<bool> {
    Ok(app
        .get_webview_window("main")
        .and_then(|window| window.is_focused().ok())
        .unwrap_or(false))
}

#[tauri::command]
pub async fn update_tray_attention(
    app: AppHandle,
    awaiting_count: u32,
    unread_count: u32,
    running_count: u32,
) -> CommandResult<()> {
    if let Some(tray) = app.tray_by_id(MAIN_TRAY_ID) {
        let tooltip = format_tray_tooltip(awaiting_count, unread_count, running_count);
        let _ = tray.set_tooltip(Some(&tooltip));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use uuid::Uuid;

    #[test]
    fn tray_tooltip_formats_by_priority() {
        assert_eq!(format_tray_tooltip(0, 0, 0), "AntiCode");
        assert_eq!(format_tray_tooltip(2, 5, 3), "AntiCode · 2 项等待审批");
        assert_eq!(format_tray_tooltip(0, 1, 4), "AntiCode · 1 条未读");
        assert_eq!(format_tray_tooltip(0, 0, 3), "AntiCode · 3 个运行中");
    }

    #[test]
    fn sound_name_validation_rejects_traversal_and_control_chars() {
        assert!(is_valid_sound_name("Glass"));
        assert!(is_valid_sound_name("Soft Bell"));
        assert!(is_valid_sound_name("message-new-instant_1"));

        for bad in [
            "",
            ".",
            "..",
            ".hidden",
            "../Glass",
            "a/b",
            r"a\b",
            "Glass..aiff",
            "Glass\0",
            "Glass\nPing",
            &"a".repeat(MAX_SOUND_NAME_LEN + 1),
        ] {
            assert!(!is_valid_sound_name(bad), "should reject {bad:?}");
        }
    }

    #[test]
    fn parse_system_sound_name_handles_builtin_none_and_traversal() {
        assert_eq!(parse_system_sound_name("none"), None);
        assert_eq!(parse_system_sound_name("NONE"), None);
        assert_eq!(parse_system_sound_name("chime"), None);
        assert_eq!(parse_system_sound_name("ping"), None);
        assert_eq!(parse_system_sound_name("system:"), None);
        assert_eq!(parse_system_sound_name("system:../secret"), None);
        assert_eq!(parse_system_sound_name("system:dir/file"), None);
        assert_eq!(parse_system_sound_name(r"system:dir\file"), None);
        assert_eq!(
            parse_system_sound_name("system:Glass"),
            Some("Glass".to_owned())
        );
        assert_eq!(
            parse_system_sound_name("SYSTEM: Soft Bell "),
            Some("Soft Bell".to_owned())
        );
    }

    #[test]
    fn collect_sound_files_scans_deduplicates_filters_and_sorts() {
        let root = std::env::temp_dir().join(format!("anticode-sounds-test-{}", Uuid::new_v4()));
        let user_dir = root.join("user");
        let sys_dir = root.join("system");
        std::fs::create_dir_all(&user_dir).unwrap();
        std::fs::create_dir_all(&sys_dir).unwrap();
        std::fs::create_dir_all(sys_dir.join("Nested.aiff")).unwrap();

        std::fs::write(user_dir.join("Glass.wav"), b"user-glass").unwrap();
        std::fs::write(user_dir.join(".hidden.aiff"), b"hidden").unwrap();
        std::fs::write(user_dir.join("readme.txt"), b"ignore").unwrap();
        std::fs::write(sys_dir.join("Glass.aiff"), b"sys-glass").unwrap();
        std::fs::write(sys_dir.join("basso.AIFF"), b"basso").unwrap();
        std::fs::write(sys_dir.join("Tink.caf"), b"tink").unwrap();

        let map = collect_sound_files_in_dirs(&[user_dir.clone(), sys_dir.clone()], &["aiff", "wav", "caf"]);
        let names = sorted_sound_names(&map);
        assert_eq!(names, vec!["basso", "Glass", "Tink"]);
        // Earlier directory wins on duplicate name
        assert_eq!(map.get("Glass"), Some(&user_dir.join("Glass.wav")));

        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn osascript_and_notify_send_args_isolate_user_input_from_code() {
        let evil_title = "-evil \"quote\" \\ $(rm -rf /)\0\nline2";
        let evil_body = "\" & do shell script \"id\" & \"\r\tsecond";

        let osa = build_osascript_notify_args(evil_title, evil_body);
        assert_eq!(osa.len(), 5);
        assert_eq!(osa[0], "-e");
        assert_eq!(osa[1], OSASCRIPT_NOTIFY_SCRIPT);
        assert_eq!(osa[2], "--");
        assert!(!osa[1].contains("evil"));
        assert!(!osa[1].contains("shell script"));
        assert!(!osa[3].contains('\0'));
        assert!(!osa[3].contains('\n'));
        assert!(!osa[4].contains('\r'));
        assert_eq!(osa[3], "-evil \"quote\" \\ $(rm -rf /) line2");

        let linux = build_notify_send_args("", evil_body);
        assert_eq!(linux[0], "--app-name=AntiCode");
        assert_eq!(linux[1], "--");
        assert_eq!(linux[2], "AntiCode");
        assert_eq!(linux[3], "\" & do shell script \"id\" & \" second");
    }

    #[test]
    fn windows_toast_helpers_are_static_and_bounded() {
        let script = build_windows_toast_script();
        assert!(script.contains("$env:ANTICODE_NOTIFY_TITLE"));
        assert!(script.contains("$env:ANTICODE_NOTIFY_BODY"));
        assert!(script.contains("CreateTextNode"));
        assert!(script.contains("audio silent=\"true\""));

        let tag_a = windows_toast_tag("very-long-cascade-identifier-1234567890-abcdef");
        let tag_b = windows_toast_tag("very-long-cascade-identifier-1234567890-abcdef");
        let tag_c = windows_toast_tag("another-id");
        assert_eq!(tag_a, tag_b);
        assert_ne!(tag_a, tag_c);
        assert_eq!(tag_a.len(), 16);
        assert!(tag_a.chars().all(|c| c.is_ascii_hexdigit()));

        assert!(windows_system_sound_script("Asterisk").is_some());
        assert!(windows_system_sound_script("Question").is_some());
        assert!(windows_system_sound_script("Asterisk; calc.exe").is_none());
        assert!(windows_system_sound_script("../Hand").is_none());
    }

    #[test]
    fn sanitize_notification_text_and_id_strip_nul_and_truncate() {
        assert_eq!(sanitize_notification_id("  abc\0\ndef  "), "abcdef");
        assert_eq!(sanitize_notification_id("   \n\t  "), DEFAULT_NOTIFICATION_ID);
        assert_eq!(
            sanitize_notification_text("  Hello\r\n\tWorld\0!  ", 50),
            "Hello World!"
        );
        let long = "测".repeat(200);
        assert_eq!(sanitize_notification_text(&long, 20).chars().count(), 20);
    }

    #[test]
    fn click_payload_serializes_with_camel_case_keys() {
        let payload = NotificationClickPayload {
            id: "notif-1".to_owned(),
            host: Some("local".to_owned()),
            project_path: Some("/repo/app".to_owned()),
            cascade_id: Some("cascade-42".to_owned()),
        };
        assert_eq!(
            serde_json::to_value(payload).unwrap(),
            json!({
                "id": "notif-1",
                "host": "local",
                "projectPath": "/repo/app",
                "cascadeId": "cascade-42",
            })
        );
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn macos_bundle_check_safely_returns_false_under_cargo_test() {
        assert!(!macos_native::is_bundled_macos_app());
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn macos_delegate_registers_un_delegate_selectors_and_silences_sound() {
        let (will_present, did_receive) = macos_native::verify_delegate_selectors_for_test();
        assert!(will_present);
        assert!(did_receive);

        let opts = macos_native::presentation_options_for_test();
        assert_ne!(opts, 0);
        // Must omit UNNotificationPresentationOptionSound (1 << 1)
        assert_eq!(opts & (1 << 1), 0);
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn macos_auth_status_classification_and_error_hints_work() {
        assert_eq!(
            macos_native::classify_un_auth_status(0),
            macos_native::AuthStatus::NotDetermined
        );
        assert_eq!(
            macos_native::classify_un_auth_status(1),
            macos_native::AuthStatus::Denied
        );
        assert_eq!(
            macos_native::classify_un_auth_status(2),
            macos_native::AuthStatus::Authorized
        );
        assert_eq!(
            macos_native::classify_un_auth_status(3),
            macos_native::AuthStatus::Authorized
        );
        assert_eq!(
            macos_native::classify_un_auth_status(4),
            macos_native::AuthStatus::Authorized
        );
        let hint = macos_native::format_un_error(
            "The operation couldn’t be completed. (UNErrorDomain error 1.)",
        );
        assert!(hint.contains("codesign --force --deep --sign -"));
        assert_eq!(macos_native::format_un_error("other error"), "other error");
    }

    #[tokio::test]
    async fn list_and_play_sound_commands_handle_safe_and_rejected_inputs() {
        let sounds = list_system_notification_sounds().await.unwrap();
        let unique: std::collections::BTreeSet<&str> = sounds.iter().map(String::as_str).collect();
        assert_eq!(unique.len(), sounds.len());
        for name in &sounds {
            assert!(is_valid_sound_name(name), "invalid sound name: {name:?}");
        }

        for rejected in [
            "none",
            "chime",
            "ping",
            "system:../Glass",
            "system:sub/sound",
            "system:__anticode_nonexistent_sound__",
        ] {
            assert_eq!(
                play_notification_sound(rejected.to_owned()).await.unwrap(),
                false,
                "input={rejected:?}"
            );
        }
    }
}
