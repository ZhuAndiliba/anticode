use anyhow::{Context, Result, bail};
use russh::{ChannelMsg, client, keys};
use serde::{Deserialize, Serialize};
use std::{
    borrow::Cow,
    collections::BTreeMap,
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};
use tokio::{
    fs,
    io::AsyncWriteExt,
    process::Command,
    sync::Mutex,
    time::timeout,
};
use uuid::Uuid;

pub const LOCAL_ALIAS: &str = "local";
pub const WSL_PREFIX: &str = "wsl:";
pub const HOST_KEY_UNKNOWN_PREFIX: &str = "HOST_KEY_UNKNOWN:";
pub const HOST_KEY_CHANGED_PREFIX: &str = "HOST_KEY_CHANGED:";

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum TargetKind {
    Local,
    Wsl,
    Ssh,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum AuthMethod {
    AppKey,
    Password,
    PrivateKey,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Host {
    pub alias: String,
    pub label: String,
    pub kind: TargetKind,
    pub hostname: String,
    pub user: String,
    pub port: u16,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub wsl_distro: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub auth_method: Option<AuthMethod>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub private_key_path: Option<String>,
    #[serde(default)]
    pub has_password: bool,
    #[serde(default)]
    pub has_passphrase: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub enum DataDirMode {
    #[default]
    Shared,
    Isolated,
}

impl DataDirMode {
    pub fn app_data_dir_name(self) -> &'static str {
        match self {
            Self::Shared => "antigravity",
            Self::Isolated => "antigravity-desktop",
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppSettings {
    pub auto_connect: bool,
    pub default_target: String,
    #[serde(default)]
    pub data_dir_mode: DataDirMode,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub host_data_dir_modes: BTreeMap<String, DataDirMode>,
}

impl AppSettings {
    pub fn effective_data_dir_mode(&self, host: &str) -> DataDirMode {
        self.host_data_dir_modes
            .get(host)
            .copied()
            .unwrap_or(self.data_dir_mode)
    }
}

impl Default for AppSettings {
    fn default() -> Self {
        Self {
            auto_connect: true,
            default_target: LOCAL_ALIAS.to_owned(),
            data_dir_mode: DataDirMode::Shared,
            host_data_dir_modes: BTreeMap::new(),
        }
    }
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SshHostInput {
    pub previous_alias: Option<String>,
    pub alias: String,
    pub hostname: String,
    pub port: u16,
    pub user: String,
    pub auth_method: AuthMethod,
    pub password: Option<String>,
    pub private_key_path: Option<String>,
    pub passphrase: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KnownHostRecord {
    pub endpoint: String,
    pub hostname: String,
    pub port: u16,
    pub algorithm: String,
    pub fingerprint: String,
    pub public_key: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HostKeyPrompt {
    pub hostname: String,
    pub port: u16,
    pub algorithm: String,
    pub fingerprint: String,
    pub public_key: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub previous_fingerprint: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StoredSshHost {
    alias: String,
    hostname: String,
    port: u16,
    user: String,
    auth_method: AuthMethod,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    password: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    private_key_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    passphrase: Option<String>,
}

impl StoredSshHost {
    fn to_host(&self) -> Host {
        Host {
            alias: self.alias.clone(),
            label: self.alias.clone(),
            kind: TargetKind::Ssh,
            hostname: self.hostname.clone(),
            user: self.user.clone(),
            port: self.port,
            wsl_distro: None,
            auth_method: Some(self.auth_method.clone()),
            private_key_path: self.private_key_path.clone(),
            has_password: self.password.as_deref().is_some_and(|s| !s.is_empty()),
            has_passphrase: self.passphrase.as_deref().is_some_and(|s| !s.is_empty()),
        }
    }
}

#[derive(Clone, Debug)]
pub enum ResolvedAuth {
    AppKey {
        private_key_path: PathBuf,
    },
    Password {
        password: String,
    },
    PrivateKey {
        path: PathBuf,
        passphrase: Option<String>,
    },
}

#[derive(Clone, Debug)]
pub struct SshSettings {
    pub host: Host,
    pub auth: ResolvedAuth,
    pub expected_host_key: Option<KnownHostRecord>,
}

#[derive(Clone, Debug)]
pub enum TargetTransport {
    Local,
    Wsl { distro: String },
    Ssh(SshSettings),
}

#[derive(Clone, Debug)]
pub struct ResolvedTarget {
    pub host: Host,
    pub transport: TargetTransport,
}

#[derive(Clone)]
pub struct SshStore {
    config_dir: PathBuf,
    io_lock: Arc<Mutex<()>>,
}

pub(crate) fn hidden_command(program: &str) -> Command {
    #[allow(unused_mut)]
    let mut command = Command::new(program);
    #[cfg(windows)]
    {
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        command.creation_flags(CREATE_NO_WINDOW);
    }
    command
}

pub fn extract_host_key_error(err: &anyhow::Error) -> Option<String> {
    let text = format!("{err:#}");
    for prefix in [HOST_KEY_UNKNOWN_PREFIX, HOST_KEY_CHANGED_PREFIX] {
        if let Some(idx) = text.find(prefix) {
            return Some(text[idx..].to_owned());
        }
    }
    None
}

pub fn wrap_preserving_host_key(
    err: anyhow::Error,
    context: impl std::fmt::Display,
) -> anyhow::Error {
    if let Some(raw) = extract_host_key_error(&err) {
        return anyhow::anyhow!(raw);
    }
    err.context(context.to_string())
}

pub fn endpoint_key(hostname: &str, port: u16) -> String {
    format!("{}:{}", hostname.trim().to_ascii_lowercase(), port)
}

pub fn local_host() -> Host {
    let user = std::env::var("USER")
        .or_else(|_| std::env::var("USERNAME"))
        .unwrap_or_default();
    Host {
        alias: LOCAL_ALIAS.to_owned(),
        label: "本机".to_owned(),
        kind: TargetKind::Local,
        hostname: "localhost".to_owned(),
        user,
        port: 0,
        wsl_distro: None,
        auth_method: None,
        private_key_path: None,
        has_password: false,
        has_passphrase: false,
    }
}

pub fn wsl_host(distro: String) -> Host {
    Host {
        alias: format!("{WSL_PREFIX}{distro}"),
        label: format!("WSL · {distro}"),
        kind: TargetKind::Wsl,
        hostname: "localhost".to_owned(),
        user: String::new(),
        port: 0,
        wsl_distro: Some(distro),
        auth_method: None,
        private_key_path: None,
        has_password: false,
        has_passphrase: false,
    }
}

pub fn parse_wsl_list_output(bytes: &[u8]) -> Vec<String> {
    if bytes.is_empty() {
        return Vec::new();
    }
    let decoded = if bytes.starts_with(&[0xFF, 0xFE]) {
        decode_utf16_le(&bytes[2..])
    } else if bytes.starts_with(&[0xFE, 0xFF]) {
        decode_utf16_be(&bytes[2..])
    } else if bytes.len() >= 2
        && bytes.len().is_multiple_of(2)
        && bytes.iter().skip(1).step_by(2).any(|&b| b == 0)
    {
        decode_utf16_le(bytes)
    } else {
        String::from_utf8_lossy(bytes).into_owned()
    };

    let mut distros = Vec::new();
    for line in decoded.trim_start_matches('\u{feff}').lines() {
        let cleaned = line
            .replace('\0', "")
            .replace('\r', "")
            .trim()
            .to_owned();
        if !cleaned.is_empty() && !distros.iter().any(|existing| existing == &cleaned) {
            distros.push(cleaned);
        }
    }
    distros
}

fn decode_utf16_le(bytes: &[u8]) -> String {
    let units: Vec<u16> = bytes
        .chunks_exact(2)
        .map(|chunk| u16::from_le_bytes([chunk[0], chunk[1]]))
        .collect();
    String::from_utf16_lossy(&units)
}

fn decode_utf16_be(bytes: &[u8]) -> String {
    let units: Vec<u16> = bytes
        .chunks_exact(2)
        .map(|chunk| u16::from_be_bytes([chunk[0], chunk[1]]))
        .collect();
    String::from_utf16_lossy(&units)
}

pub async fn discover_wsl_targets() -> Vec<Host> {
    #[cfg(windows)]
    {
        let Ok(Ok(output)) = timeout(
            Duration::from_secs(5),
            hidden_command("wsl.exe")
                .args(["-l", "-q"])
                .kill_on_drop(true)
                .output(),
        )
        .await
        else {
            return Vec::new();
        };
        if !output.status.success() {
            return Vec::new();
        }
        parse_wsl_list_output(&output.stdout)
            .into_iter()
            .map(wsl_host)
            .collect()
    }
    #[cfg(not(windows))]
    {
        Vec::new()
    }
}

fn expand_tilde_path(raw: &str) -> PathBuf {
    let trimmed = raw.trim();
    if let Some(rest) = trimmed
        .strip_prefix("~/")
        .or_else(|| trimmed.strip_prefix("~\\"))
        && let Some(home) = std::env::home_dir()
    {
        return home.join(rest);
    }
    PathBuf::from(trimmed)
}

fn validate_alias(alias: &str) -> Result<String> {
    let alias = alias.trim();
    if alias.is_empty() {
        bail!("Alias cannot be empty.");
    }
    if alias.len() > 64 {
        bail!("Alias is too long.");
    }
    if alias.eq_ignore_ascii_case(LOCAL_ALIAS) {
        bail!("Alias 'local' is reserved for the built-in local target.");
    }
    if alias.to_ascii_lowercase().starts_with(WSL_PREFIX) {
        bail!("Aliases starting with 'wsl:' are reserved for WSL targets.");
    }
    if alias
        .chars()
        .any(|c| c.is_whitespace() || c.is_control() || matches!(c, '/' | '\\'))
    {
        bail!("Alias cannot contain spaces, slashes, or control characters.");
    }
    Ok(alias.to_owned())
}

fn validate_non_empty_field(value: &str, name: &str) -> Result<String> {
    let value = value.trim();
    if value.is_empty() {
        bail!("{name} cannot be empty.");
    }
    if value.chars().any(|c| c.is_whitespace() || c.is_control()) {
        bail!("{name} cannot contain spaces or control characters.");
    }
    Ok(value.to_owned())
}

async fn ensure_dir(path: &Path, private: bool) -> Result<()> {
    fs::create_dir_all(path)
        .await
        .with_context(|| format!("Creating directory {}", path.display()))?;
    #[cfg(unix)]
    if private {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(path, std::fs::Permissions::from_mode(0o700)).await;
    }
    #[cfg(not(unix))]
    let _ = private;
    Ok(())
}

async fn write_atomic(path: &Path, bytes: &[u8], mode: u32, private_parent: bool) -> Result<()> {
    if let Some(parent) = path.parent() {
        ensure_dir(parent, private_parent).await?;
    }
    let tmp = path.with_extension(format!("{}.tmp", Uuid::new_v4()));
    let write_res: Result<()> = async {
        let mut opts = fs::OpenOptions::new();
        opts.write(true).create_new(true);
        #[cfg(unix)]
        {
            opts.mode(mode);
        }
        let mut file = opts
            .open(&tmp)
            .await
            .with_context(|| format!("Creating temp file {}", tmp.display()))?;
        file.write_all(bytes).await?;
        file.flush().await?;
        drop(file);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&tmp, std::fs::Permissions::from_mode(mode)).await?;
        }
        #[cfg(not(unix))]
        let _ = mode;
        fs::rename(&tmp, path)
            .await
            .with_context(|| format!("Writing {}", path.display()))?;
        Ok(())
    }
    .await;
    if write_res.is_err() {
        let _ = fs::remove_file(&tmp).await;
    }
    write_res
}

fn generate_ed25519_keypair() -> Result<(String, String)> {
    let mut seed = [0u8; 32];
    getrandom::fill(&mut seed).map_err(|err| anyhow::anyhow!("CSPRNG failed: {err}"))?;
    let keypair = keys::ssh_key::private::Ed25519Keypair::from_seed(&seed);
    let private_key = keys::PrivateKey::new(
        keys::ssh_key::private::KeypairData::Ed25519(keypair),
        "antigravity-desktop",
    )
    .context("Building Ed25519 SSH private key")?;
    let private_pem = private_key
        .to_openssh(keys::ssh_key::LineEnding::LF)
        .context("Encoding Ed25519 private key")?;
    let public_openssh = private_key
        .public_key()
        .to_openssh()
        .context("Encoding Ed25519 public key")?;
    Ok((private_pem.to_string(), format!("{public_openssh}\n")))
}

impl SshStore {
    pub fn new(config_dir: PathBuf) -> Self {
        Self {
            config_dir,
            io_lock: Arc::new(Mutex::new(())),
        }
    }

    pub fn config_dir(&self) -> &Path {
        &self.config_dir
    }

    pub fn default_app_config_dir() -> Result<PathBuf> {
        let identifier = "com.zhuandiliba.antigravitydesktop";
        #[cfg(target_os = "macos")]
        {
            let home = std::env::home_dir().context("Could not find home directory")?;
            return Ok(home
                .join("Library")
                .join("Application Support")
                .join(identifier));
        }
        #[cfg(target_os = "windows")]
        {
            if let Ok(appdata) = std::env::var("APPDATA")
                && !appdata.is_empty()
            {
                return Ok(PathBuf::from(appdata).join(identifier));
            }
            let home = std::env::home_dir().context("Could not find home directory")?;
            return Ok(home
                .join("AppData")
                .join("Roaming")
                .join(identifier));
        }
        #[cfg(not(any(target_os = "macos", target_os = "windows")))]
        {
            if let Ok(xdg) = std::env::var("XDG_CONFIG_HOME")
                && !xdg.is_empty()
            {
                return Ok(PathBuf::from(xdg).join(identifier));
            }
            let home = std::env::home_dir().context("Could not find home directory")?;
            Ok(home.join(".config").join(identifier))
        }
    }

    fn settings_path(&self) -> PathBuf {
        self.config_dir.join("settings.json")
    }

    fn hosts_path(&self) -> PathBuf {
        self.config_dir.join("ssh_hosts.json")
    }

    fn ssh_dir(&self) -> PathBuf {
        self.config_dir.join("ssh")
    }

    fn known_hosts_path(&self) -> PathBuf {
        self.ssh_dir().join("known_hosts.json")
    }

    fn app_private_key_path(&self) -> PathBuf {
        self.ssh_dir().join("id_ed25519")
    }

    fn app_public_key_path(&self) -> PathBuf {
        self.ssh_dir().join("id_ed25519.pub")
    }

    pub async fn get_settings(&self) -> Result<AppSettings> {
        let _guard = self.io_lock.lock().await;
        self.read_settings_unlocked().await
    }

    async fn read_settings_unlocked(&self) -> Result<AppSettings> {
        match fs::read(self.settings_path()).await {
            Ok(bytes) => {
                let mut settings: AppSettings =
                    serde_json::from_slice(&bytes).context("Invalid settings.json")?;
                if settings.default_target.trim().is_empty() {
                    settings.default_target = LOCAL_ALIAS.to_owned();
                }
                Ok(settings)
            }
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(AppSettings::default()),
            Err(err) => Err(err).context("Reading settings.json"),
        }
    }

    pub async fn save_settings(&self, mut settings: AppSettings) -> Result<AppSettings> {
        let _guard = self.io_lock.lock().await;
        let trimmed = settings.default_target.trim();
        settings.default_target = if trimmed.is_empty() {
            LOCAL_ALIAS.to_owned()
        } else {
            trimmed.to_owned()
        };
        settings.host_data_dir_modes = settings
            .host_data_dir_modes
            .into_iter()
            .filter_map(|(k, v)| {
                let k = k.trim();
                (!k.is_empty()).then(|| (k.to_owned(), v))
            })
            .collect();
        let bytes = serde_json::to_vec_pretty(&settings)?;
        write_atomic(&self.settings_path(), &bytes, 0o644, false).await?;
        Ok(settings)
    }

    pub async fn update_default_target_if_matches(
        &self,
        old_target: &str,
        new_target: &str,
    ) -> Result<()> {
        let _guard = self.io_lock.lock().await;
        let mut settings = self.read_settings_unlocked().await?;
        if settings.default_target == old_target {
            settings.default_target = new_target.to_owned();
            let bytes = serde_json::to_vec_pretty(&settings)?;
            write_atomic(&self.settings_path(), &bytes, 0o644, false).await?;
        }
        Ok(())
    }

    async fn read_stored_hosts_unlocked(&self) -> Result<Vec<StoredSshHost>> {
        match fs::read(self.hosts_path()).await {
            Ok(bytes) => serde_json::from_slice(&bytes).context("Invalid ssh_hosts.json"),
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(Vec::new()),
            Err(err) => Err(err).context("Reading ssh_hosts.json"),
        }
    }

    async fn write_stored_hosts_unlocked(&self, hosts: &[StoredSshHost]) -> Result<()> {
        let bytes = serde_json::to_vec_pretty(hosts)?;
        write_atomic(&self.hosts_path(), &bytes, 0o600, false).await
    }

    pub async fn scan_local_targets(&self) -> Vec<Host> {
        let mut targets = vec![local_host()];
        targets.extend(discover_wsl_targets().await);
        targets
    }

    pub async fn list_targets(&self) -> Result<Vec<Host>> {
        let mut targets = self.scan_local_targets().await;
        let stored = {
            let _guard = self.io_lock.lock().await;
            self.read_stored_hosts_unlocked().await?
        };
        targets.extend(stored.iter().map(StoredSshHost::to_host));
        Ok(targets)
    }

    pub async fn save_ssh_host(&self, input: SshHostInput) -> Result<Host> {
        let alias = validate_alias(&input.alias)?;
        let hostname = validate_non_empty_field(&input.hostname, "Hostname")?;
        let user = validate_non_empty_field(&input.user, "Username")?;
        if input.port == 0 {
            bail!("Port must be between 1 and 65535.");
        }
        let previous_alias = input
            .previous_alias
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned);

        let _guard = self.io_lock.lock().await;
        let mut hosts = self.read_stored_hosts_unlocked().await?;

        let existing_index = match previous_alias.as_deref() {
            Some(prev) => hosts.iter().position(|h| h.alias == prev),
            None => hosts.iter().position(|h| h.alias == alias),
        };

        // Check for duplicate alias against any other entry
        if hosts.iter().enumerate().any(|(idx, h)| {
            h.alias == alias && existing_index.is_none_or(|existing| existing != idx)
        }) {
            bail!("An SSH host with alias '{alias}' already exists.");
        }

        let existing = existing_index.map(|idx| hosts[idx].clone());

        let (password, private_key_path, passphrase) = match input.auth_method {
            AuthMethod::AppKey => (None, None, None),
            AuthMethod::Password => {
                let incoming = input.password.filter(|s| !s.is_empty());
                let resolved = incoming
                    .or_else(|| existing.as_ref().and_then(|e| e.password.clone()))
                    .filter(|s| !s.is_empty())
                    .context("Password is required for password authentication.")?;
                (Some(resolved), None, None)
            }
            AuthMethod::PrivateKey => {
                let path = input
                    .private_key_path
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .context("Private key path is required for private key authentication.")?;
                if path.chars().any(char::is_control) {
                    bail!("Private key path contains invalid characters.");
                }
                let incoming_pass = input.passphrase.filter(|s| !s.is_empty());
                let resolved_pass = incoming_pass
                    .or_else(|| existing.as_ref().and_then(|e| e.passphrase.clone()))
                    .filter(|s| !s.is_empty());
                (None, Some(path.to_owned()), resolved_pass)
            }
        };

        let record = StoredSshHost {
            alias,
            hostname,
            port: input.port,
            user,
            auth_method: input.auth_method,
            password,
            private_key_path,
            passphrase,
        };
        let result = record.to_host();

        if let Some(idx) = existing_index {
            hosts[idx] = record;
        } else {
            hosts.push(record);
        }

        self.write_stored_hosts_unlocked(&hosts).await?;
        Ok(result)
    }

    pub async fn delete_ssh_host(&self, alias: &str) -> Result<()> {
        let alias = alias.trim();
        if alias.eq_ignore_ascii_case(LOCAL_ALIAS)
            || alias.to_ascii_lowercase().starts_with(WSL_PREFIX)
        {
            bail!("Built-in local and WSL targets cannot be deleted.");
        }
        let _guard = self.io_lock.lock().await;
        let mut hosts = self.read_stored_hosts_unlocked().await?;
        let before = hosts.len();
        hosts.retain(|h| h.alias != alias);
        if hosts.len() == before {
            bail!("SSH host '{alias}' does not exist.");
        }
        self.write_stored_hosts_unlocked(&hosts).await
    }

    async fn ensure_app_keypair_unlocked(&self) -> Result<(PathBuf, String)> {
        let priv_path = self.app_private_key_path();
        let pub_path = self.app_public_key_path();
        if fs::try_exists(&priv_path).await.unwrap_or(false)
            && fs::try_exists(&pub_path).await.unwrap_or(false)
        {
            let pub_text = fs::read_to_string(&pub_path)
                .await
                .context("Reading app SSH public key")?;
            let trimmed = pub_text.trim().to_owned();
            if !trimmed.is_empty() && keys::PublicKey::from_openssh(&trimmed).is_ok() {
                return Ok((priv_path, trimmed));
            }
        }
        let (private_pem, public_openssh) = generate_ed25519_keypair()?;
        write_atomic(&priv_path, private_pem.as_bytes(), 0o600, true).await?;
        write_atomic(&pub_path, public_openssh.as_bytes(), 0o644, true).await?;
        Ok((priv_path, public_openssh.trim().to_owned()))
    }

    pub async fn app_public_key(&self) -> Result<String> {
        let _guard = self.io_lock.lock().await;
        let (_, pub_key) = self.ensure_app_keypair_unlocked().await?;
        Ok(pub_key)
    }

    pub async fn regenerate_app_key(&self) -> Result<String> {
        let _guard = self.io_lock.lock().await;
        let (private_pem, public_openssh) = generate_ed25519_keypair()?;
        write_atomic(
            &self.app_private_key_path(),
            private_pem.as_bytes(),
            0o600,
            true,
        )
        .await?;
        write_atomic(
            &self.app_public_key_path(),
            public_openssh.as_bytes(),
            0o644,
            true,
        )
        .await?;
        Ok(public_openssh.trim().to_owned())
    }

    async fn read_known_hosts_unlocked(&self) -> Result<Vec<KnownHostRecord>> {
        match fs::read(self.known_hosts_path()).await {
            Ok(bytes) => serde_json::from_slice(&bytes).context("Invalid known_hosts.json"),
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(Vec::new()),
            Err(err) => Err(err).context("Reading known_hosts.json"),
        }
    }

    async fn write_known_hosts_unlocked(&self, records: &[KnownHostRecord]) -> Result<()> {
        let bytes = serde_json::to_vec_pretty(records)?;
        write_atomic(&self.known_hosts_path(), &bytes, 0o600, true).await
    }

    pub async fn list_known_hosts(&self) -> Result<Vec<KnownHostRecord>> {
        let _guard = self.io_lock.lock().await;
        self.read_known_hosts_unlocked().await
    }

    pub async fn trust_host_key(
        &self,
        hostname: &str,
        port: u16,
        public_key: &str,
    ) -> Result<KnownHostRecord> {
        let hostname = validate_non_empty_field(hostname, "Hostname")?;
        if port == 0 {
            bail!("Port must be between 1 and 65535.");
        }
        let parsed = keys::PublicKey::from_openssh(public_key.trim())
            .context("Invalid OpenSSH host public key")?;
        let canonical = parsed
            .to_openssh()
            .context("Encoding OpenSSH host public key")?;
        let record = KnownHostRecord {
            endpoint: endpoint_key(&hostname, port),
            hostname,
            port,
            algorithm: parsed.algorithm().as_str().to_owned(),
            fingerprint: parsed.fingerprint(keys::HashAlg::Sha256).to_string(),
            public_key: canonical,
        };

        let _guard = self.io_lock.lock().await;
        let mut records = self.read_known_hosts_unlocked().await?;
        if let Some(existing) = records.iter_mut().find(|r| r.endpoint == record.endpoint) {
            *existing = record.clone();
        } else {
            records.push(record.clone());
        }
        self.write_known_hosts_unlocked(&records).await?;
        Ok(record)
    }

    pub async fn remove_known_host(&self, endpoint: &str) -> Result<()> {
        let normalized = endpoint.trim().to_ascii_lowercase();
        let _guard = self.io_lock.lock().await;
        let mut records = self.read_known_hosts_unlocked().await?;
        records.retain(|r| r.endpoint.to_ascii_lowercase() != normalized);
        self.write_known_hosts_unlocked(&records).await
    }

    pub async fn resolve_settings(&self, alias: &str) -> Result<SshSettings> {
        let _guard = self.io_lock.lock().await;
        let stored = self
            .read_stored_hosts_unlocked()
            .await?
            .into_iter()
            .find(|h| h.alias == alias)
            .with_context(|| format!("SSH host '{alias}' is not configured."))?;
        let known = self.read_known_hosts_unlocked().await?;
        let endpoint = endpoint_key(&stored.hostname, stored.port);
        let expected_host_key = known
            .into_iter()
            .find(|r| r.endpoint.eq_ignore_ascii_case(&endpoint));

        let auth = match stored.auth_method {
            AuthMethod::AppKey => {
                let (private_key_path, _) = self.ensure_app_keypair_unlocked().await?;
                ResolvedAuth::AppKey { private_key_path }
            }
            AuthMethod::Password => {
                let password = stored
                    .password
                    .clone()
                    .filter(|s| !s.is_empty())
                    .context("No password saved for this SSH host.")?;
                ResolvedAuth::Password { password }
            }
            AuthMethod::PrivateKey => {
                let raw_path = stored
                    .private_key_path
                    .as_deref()
                    .filter(|s| !s.is_empty())
                    .context("No private key path configured for this SSH host.")?;
                ResolvedAuth::PrivateKey {
                    path: expand_tilde_path(raw_path),
                    passphrase: stored.passphrase.clone().filter(|s| !s.is_empty()),
                }
            }
        };

        Ok(SshSettings {
            host: stored.to_host(),
            auth,
            expected_host_key,
        })
    }

    pub async fn resolve_target(&self, alias: &str) -> Result<ResolvedTarget> {
        if alias == LOCAL_ALIAS {
            return Ok(ResolvedTarget {
                host: local_host(),
                transport: TargetTransport::Local,
            });
        }
        if let Some(distro) = alias.strip_prefix(WSL_PREFIX) {
            #[cfg(not(windows))]
            {
                let _ = distro;
                bail!("WSL targets are only available on Windows.");
            }
            #[cfg(windows)]
            {
                let discovered = discover_wsl_targets().await;
                let host = discovered
                    .into_iter()
                    .find(|h| h.wsl_distro.as_deref() == Some(distro))
                    .with_context(|| format!("WSL distribution '{distro}' was not found."))?;
                return Ok(ResolvedTarget {
                    host,
                    transport: TargetTransport::Wsl {
                        distro: distro.to_owned(),
                    },
                });
            }
        }
        let settings = self.resolve_settings(alias).await?;
        Ok(ResolvedTarget {
            host: settings.host.clone(),
            transport: TargetTransport::Ssh(settings),
        })
    }

    pub async fn test_ssh_host(&self, alias: &str) -> Result<String> {
        let settings = self.resolve_settings(alias).await?;
        let ssh = timeout(Duration::from_secs(25), Box::pin(connect(settings)))
            .await
            .context("Timed out connecting to SSH host")??;
        let output = exec_output(&ssh, "uname -sm").await;
        let _ = ssh
            .disconnect(russh::Disconnect::ByApplication, "", "en")
            .await;
        let (code, stdout, stderr) = output?;
        if code != 0 {
            let err = stderr.trim();
            if err.is_empty() {
                bail!("Remote command exited with status {code}.");
            }
            bail!("Remote command failed: {err}");
        }
        Ok(stdout.trim().to_owned())
    }
}

pub struct VerifyHost {
    hostname: String,
    port: u16,
    expected: Option<KnownHostRecord>,
}

impl VerifyHost {
    pub fn new(hostname: String, port: u16, expected: Option<KnownHostRecord>) -> Self {
        Self {
            hostname,
            port,
            expected,
        }
    }

    pub fn verify_key(&self, key: &keys::PublicKey) -> Result<bool> {
        let algorithm = key.algorithm().as_str().to_owned();
        let fingerprint = key.fingerprint(keys::HashAlg::Sha256).to_string();
        let public_key = key
            .to_openssh()
            .context("Encoding remote SSH host public key")?;

        if let Some(expected) = &self.expected {
            let saved = keys::PublicKey::from_openssh(&expected.public_key)
                .context("Parsing stored known_hosts public key")?;
            if saved.key_data() == key.key_data() {
                return Ok(true);
            }
            let prompt = HostKeyPrompt {
                hostname: self.hostname.clone(),
                port: self.port,
                algorithm,
                fingerprint,
                public_key,
                previous_fingerprint: Some(expected.fingerprint.clone()),
            };
            bail!(
                "{HOST_KEY_CHANGED_PREFIX}{}",
                serde_json::to_string(&prompt)?
            );
        }

        let prompt = HostKeyPrompt {
            hostname: self.hostname.clone(),
            port: self.port,
            algorithm,
            fingerprint,
            public_key,
            previous_fingerprint: None,
        };
        bail!(
            "{HOST_KEY_UNKNOWN_PREFIX}{}",
            serde_json::to_string(&prompt)?
        );
    }
}

impl client::Handler for VerifyHost {
    type Error = anyhow::Error;

    async fn check_server_key(&mut self, key: &keys::PublicKeyOrCertificate) -> Result<bool> {
        let keys::PublicKeyOrCertificate::PublicKey { key, .. } = key else {
            bail!("SSH host certificates are not supported in this version.");
        };
        self.verify_key(key)
    }
}

fn preferred_host_keys(pinned: Option<keys::Algorithm>) -> russh::Preferred {
    let mut preferred = russh::Preferred::default();
    if let Some(pin) = pinned {
        let filtered: Vec<_> = preferred
            .key
            .iter()
            .filter(|algorithm| {
                pin == **algorithm
                    || matches!(pin, keys::Algorithm::Rsa { .. })
                        && matches!(algorithm, keys::Algorithm::Rsa { .. })
            })
            .cloned()
            .collect();
        if !filtered.is_empty() {
            preferred.key = Cow::Owned(filtered);
        }
    }
    preferred
}

pub async fn connect(settings: SshSettings) -> Result<client::Handle<VerifyHost>> {
    let host = settings.host;
    let pinned_algorithm = settings
        .expected_host_key
        .as_ref()
        .and_then(|record| keys::PublicKey::from_openssh(&record.public_key).ok())
        .map(|key| key.algorithm());
    let preferred = preferred_host_keys(pinned_algorithm);
    let verifier = VerifyHost::new(
        host.hostname.clone(),
        host.port,
        settings.expected_host_key,
    );
    let config = client::Config {
        keepalive_interval: Some(Duration::from_secs(25)),
        preferred,
        ..Default::default()
    };
    let mut ssh = Box::pin(client::connect(
        Arc::new(config),
        (host.hostname.as_str(), host.port),
        verifier,
    ))
    .await
    .map_err(|err| wrap_preserving_host_key(err, format!("Connecting to {}", host.alias)))?;

    let rsa_hash = ssh.best_supported_rsa_hash().await?.flatten();
    match settings.auth {
        ResolvedAuth::AppKey { private_key_path } => {
            let key = keys::load_secret_key(&private_key_path, None)
                .context("Loading software-managed SSH private key")?;
            let key = keys::PrivateKeyWithHashAlg::new(Arc::new(key), rsa_hash);
            if ssh.authenticate_publickey(&host.user, key).await?.success() {
                return Ok(ssh);
            }
            bail!(
                "SSH key authentication for {} failed. Make sure the app's Ed25519 public key is added to remote ~/.ssh/authorized_keys.",
                host.alias
            );
        }
        ResolvedAuth::Password { password } => {
            if ssh
                .authenticate_password(&host.user, &password)
                .await?
                .success()
            {
                return Ok(ssh);
            }
            // Fallback for servers configured with PAM keyboard-interactive password prompts
            if let Ok(resp) = ssh
                .authenticate_keyboard_interactive_start(&host.user, None::<String>)
                .await
            {
                let mut current = resp;
                for _ in 0..3 {
                    match current {
                        client::KeyboardInteractiveAuthResponse::Success => return Ok(ssh),
                        client::KeyboardInteractiveAuthResponse::InfoRequest { prompts, .. } => {
                            let answers = vec![password.clone(); prompts.len()];
                            match ssh
                                .authenticate_keyboard_interactive_respond(answers)
                                .await
                            {
                                Ok(next) => current = next,
                                Err(_) => break,
                            }
                        }
                        client::KeyboardInteractiveAuthResponse::Failure { .. } => break,
                    }
                }
            }
            bail!(
                "SSH password authentication for {} failed. Check username and password.",
                host.alias
            );
        }
        ResolvedAuth::PrivateKey { path, passphrase } => {
            let key = keys::load_secret_key(&path, passphrase.as_deref()).with_context(|| {
                format!(
                    "Loading private key {} (check path and passphrase)",
                    path.display()
                )
            })?;
            let key = keys::PrivateKeyWithHashAlg::new(Arc::new(key), rsa_hash);
            if ssh.authenticate_publickey(&host.user, key).await?.success() {
                return Ok(ssh);
            }
            bail!(
                "SSH private key authentication for {} failed. Check the key file and remote authorized_keys.",
                host.alias
            );
        }
    }
}

pub(crate) async fn exec_output(
    ssh: &client::Handle<VerifyHost>,
    command: &str,
) -> Result<(u32, String, String)> {
    let mut channel = ssh.channel_open_session().await?;
    channel.exec(true, command).await?;
    let mut stdout = Vec::new();
    let mut stderr = Vec::new();
    let mut exit_code = None;
    while let Some(event) = channel.wait().await {
        match event {
            ChannelMsg::Data { data } if stdout.len() < 4 * 1024 * 1024 => {
                stdout.extend_from_slice(&data);
            }
            ChannelMsg::ExtendedData { data, .. } if stderr.len() < 1024 * 1024 => {
                stderr.extend_from_slice(&data);
            }
            ChannelMsg::ExitStatus { exit_status } => exit_code = Some(exit_status),
            ChannelMsg::Close | ChannelMsg::Failure => break,
            _ => {}
        }
    }
    Ok((
        exit_code.unwrap_or(1),
        String::from_utf8_lossy(&stdout).into_owned(),
        String::from_utf8_lossy(&stderr).into_owned(),
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_store() -> (PathBuf, SshStore) {
        let dir = std::env::temp_dir().join(format!("agd-ssh-test-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        (dir.clone(), SshStore::new(dir))
    }

    #[test]
    fn parses_wsl_utf16le_with_and_without_bom_and_utf8() {
        // UTF-16LE with BOM + CRLF + trailing NUL + blank lines + duplicate
        let text = "Ubuntu-24.04\r\n\r\nDebian\0\r\nUbuntu-24.04\r\n";
        let mut utf16_bom = vec![0xFF, 0xFE];
        for unit in text.encode_utf16() {
            utf16_bom.extend_from_slice(&unit.to_le_bytes());
        }
        assert_eq!(parse_wsl_list_output(&utf16_bom), ["Ubuntu-24.04", "Debian"]);

        // UTF-16LE without BOM
        let utf16_no_bom = &utf16_bom[2..];
        assert_eq!(
            parse_wsl_list_output(utf16_no_bom),
            ["Ubuntu-24.04", "Debian"]
        );

        // UTF-8 fallback
        assert_eq!(
            parse_wsl_list_output(b"\xEF\xBB\xBFArch\r\n\nUbuntu\n"),
            ["Arch", "Ubuntu"]
        );
        assert!(parse_wsl_list_output(b"").is_empty());
    }

    #[test]
    fn rsa_pins_limit_negotiation_to_rsa_including_sha2() {
        let default = russh::Preferred::default();
        let preferred = preferred_host_keys(Some(keys::Algorithm::Rsa { hash: None }));
        assert_eq!(
            preferred.key,
            default
                .key
                .iter()
                .filter(|algorithm| matches!(algorithm, keys::Algorithm::Rsa { .. }))
                .cloned()
                .collect::<Vec<_>>()
        );
        assert!(
            preferred
                .key
                .iter()
                .any(|algorithm| matches!(algorithm, keys::Algorithm::Rsa { hash: Some(_) }))
        );
        assert_eq!(preferred_host_keys(None).key, default.key);
    }

    #[tokio::test]
    async fn settings_default_and_persist() {
        let (dir, store) = temp_store();
        let defaults = store.get_settings().await.unwrap();
        assert_eq!(
            defaults,
            AppSettings {
                auto_connect: true,
                default_target: "local".into(),
                data_dir_mode: DataDirMode::Shared,
                host_data_dir_modes: BTreeMap::new(),
            }
        );

        let updated = store
            .save_settings(AppSettings {
                auto_connect: false,
                default_target: "prod-box".into(),
                data_dir_mode: DataDirMode::Isolated,
                host_data_dir_modes: BTreeMap::from([(
                    "wsl:Ubuntu-24.04".into(),
                    DataDirMode::Shared,
                )]),
            })
            .await
            .unwrap();
        assert_eq!(updated.auto_connect, false);
        assert_eq!(updated.default_target, "prod-box");
        assert_eq!(updated.data_dir_mode, DataDirMode::Isolated);
        assert_eq!(
            updated.effective_data_dir_mode("wsl:Ubuntu-24.04"),
            DataDirMode::Shared
        );
        assert_eq!(store.get_settings().await.unwrap(), updated);

        std::fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    async fn ssh_host_crud_preserves_secrets_and_hides_them_in_host() {
        let (dir, store) = temp_store();

        // Local is always first
        let initial = store.list_targets().await.unwrap();
        assert_eq!(initial[0].alias, "local");
        assert_eq!(initial[0].kind, TargetKind::Local);

        // Reject reserved aliases
        assert!(
            store
                .save_ssh_host(SshHostInput {
                    previous_alias: None,
                    alias: "local".into(),
                    hostname: "10.0.0.1".into(),
                    port: 22,
                    user: "root".into(),
                    auth_method: AuthMethod::AppKey,
                    password: None,
                    private_key_path: None,
                    passphrase: None,
                })
                .await
                .is_err()
        );
        assert!(
            store
                .save_ssh_host(SshHostInput {
                    previous_alias: None,
                    alias: "wsl:Ubuntu".into(),
                    hostname: "10.0.0.1".into(),
                    port: 22,
                    user: "root".into(),
                    auth_method: AuthMethod::AppKey,
                    password: None,
                    private_key_path: None,
                    passphrase: None,
                })
                .await
                .is_err()
        );

        // Create password host
        let host = store
            .save_ssh_host(SshHostInput {
                previous_alias: None,
                alias: "dev".into(),
                hostname: "192.168.1.10".into(),
                port: 2222,
                user: "alice".into(),
                auth_method: AuthMethod::Password,
                password: Some("s3cr3t!".into()),
                private_key_path: None,
                passphrase: None,
            })
            .await
            .unwrap();
        assert!(host.has_password);
        assert!(!host.has_passphrase);
        let serialized = serde_json::to_string(&host).unwrap();
        assert!(!serialized.contains("s3cr3t!"));

        // Edit host renaming alias with empty password -> preserves secret
        let edited = store
            .save_ssh_host(SshHostInput {
                previous_alias: Some("dev".into()),
                alias: "dev-renamed".into(),
                hostname: "192.168.1.11".into(),
                port: 2222,
                user: "alice".into(),
                auth_method: AuthMethod::Password,
                password: Some(String::new()),
                private_key_path: None,
                passphrase: None,
            })
            .await
            .unwrap();
        assert_eq!(edited.alias, "dev-renamed");
        assert!(edited.has_password);
        let resolved = store.resolve_settings("dev-renamed").await.unwrap();
        match resolved.auth {
            ResolvedAuth::Password { password } => assert_eq!(password, "s3cr3t!"),
            other => panic!("expected password auth, got {other:?}"),
        }

        // Private key with passphrase preservation
        let pk = store
            .save_ssh_host(SshHostInput {
                previous_alias: None,
                alias: "keyhost".into(),
                hostname: "10.0.0.2".into(),
                port: 22,
                user: "bob".into(),
                auth_method: AuthMethod::PrivateKey,
                password: None,
                private_key_path: Some("/tmp/my_key".into()),
                passphrase: Some("pass-123".into()),
            })
            .await
            .unwrap();
        assert!(pk.has_passphrase);
        assert!(!serde_json::to_string(&pk).unwrap().contains("pass-123"));

        store
            .save_ssh_host(SshHostInput {
                previous_alias: Some("keyhost".into()),
                alias: "keyhost".into(),
                hostname: "10.0.0.3".into(),
                port: 22,
                user: "bob".into(),
                auth_method: AuthMethod::PrivateKey,
                password: None,
                private_key_path: Some("/tmp/my_key".into()),
                passphrase: None,
            })
            .await
            .unwrap();
        let resolved_pk = store.resolve_settings("keyhost").await.unwrap();
        match resolved_pk.auth {
            ResolvedAuth::PrivateKey { passphrase, .. } => {
                assert_eq!(passphrase.as_deref(), Some("pass-123"));
            }
            other => panic!("expected private key auth, got {other:?}"),
        }

        // Cannot delete local, can delete SSH host
        assert!(store.delete_ssh_host("local").await.is_err());
        store.delete_ssh_host("dev-renamed").await.unwrap();
        store.delete_ssh_host("keyhost").await.unwrap();
        let remaining = store.list_targets().await.unwrap();
        assert!(!remaining.iter().any(|h| h.kind == TargetKind::Ssh));

        std::fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    async fn app_ed25519_keygen_and_regeneration_and_permissions() {
        let (dir, store) = temp_store();
        let pub1 = store.app_public_key().await.unwrap();
        assert!(pub1.starts_with("ssh-ed25519 "));
        assert!(keys::PublicKey::from_openssh(&pub1).is_ok());
        // Calling again returns the same key
        assert_eq!(store.app_public_key().await.unwrap(), pub1);

        // Private key is loadable by russh
        let loaded = keys::load_secret_key(store.app_private_key_path(), None).unwrap();
        assert_eq!(loaded.public_key().to_openssh().unwrap(), pub1);

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let priv_mode = std::fs::metadata(store.app_private_key_path())
                .unwrap()
                .permissions()
                .mode()
                & 0o777;
            let pub_mode = std::fs::metadata(store.app_public_key_path())
                .unwrap()
                .permissions()
                .mode()
                & 0o777;
            assert_eq!(priv_mode, 0o600);
            assert_eq!(pub_mode, 0o644);
        }

        let pub2 = store.regenerate_app_key().await.unwrap();
        assert!(pub2.starts_with("ssh-ed25519 "));
        assert_ne!(pub1, pub2);

        std::fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    async fn known_hosts_unknown_trusted_changed_and_prefix_preservation() {
        let (dir, store) = temp_store();
        let (_, pub1_line) = generate_ed25519_keypair().unwrap();
        let (_, pub2_line) = generate_ed25519_keypair().unwrap();
        let key1 = keys::PublicKey::from_openssh(pub1_line.trim()).unwrap();
        let key2 = keys::PublicKey::from_openssh(pub2_line.trim()).unwrap();

        // 1. Unknown host key
        let verifier = VerifyHost::new("example.com".into(), 2222, None);
        let err = verifier.verify_key(&key1).unwrap_err();
        let wrapped = wrap_preserving_host_key(err, "Connecting to dev");
        let msg = format!("{wrapped:#}");
        assert!(msg.starts_with(HOST_KEY_UNKNOWN_PREFIX), "got: {msg}");
        let prompt: HostKeyPrompt =
            serde_json::from_str(msg.strip_prefix(HOST_KEY_UNKNOWN_PREFIX).unwrap()).unwrap();
        assert_eq!(prompt.hostname, "example.com");
        assert_eq!(prompt.port, 2222);
        assert_eq!(prompt.algorithm, "ssh-ed25519");
        assert!(prompt.fingerprint.starts_with("SHA256:"));
        assert_eq!(prompt.previous_fingerprint, None);

        // 2. Trust host key and verify match
        let saved = store
            .trust_host_key(&prompt.hostname, prompt.port, &prompt.public_key)
            .await
            .unwrap();
        assert_eq!(saved.endpoint, "example.com:2222");
        assert_eq!(store.list_known_hosts().await.unwrap().len(), 1);

        let verifier_trusted = VerifyHost::new("example.com".into(), 2222, Some(saved.clone()));
        assert!(verifier_trusted.verify_key(&key1).unwrap());

        // 3. Different key triggers HOST_KEY_CHANGED with previousFingerprint
        let err_changed = verifier_trusted.verify_key(&key2).unwrap_err();
        let msg_changed = format!("{err_changed:#}");
        assert!(
            msg_changed.starts_with(HOST_KEY_CHANGED_PREFIX),
            "got: {msg_changed}"
        );
        let changed_prompt: HostKeyPrompt =
            serde_json::from_str(msg_changed.strip_prefix(HOST_KEY_CHANGED_PREFIX).unwrap())
                .unwrap();
        assert_eq!(
            changed_prompt.previous_fingerprint.as_deref(),
            Some(saved.fingerprint.as_str())
        );
        assert_ne!(changed_prompt.fingerprint, saved.fingerprint);

        // 4. Remove known host
        store.remove_known_host("example.com:2222").await.unwrap();
        assert!(store.list_known_hosts().await.unwrap().is_empty());

        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn app_settings_supports_per_host_data_dir_modes_and_legacy_json() {
        let legacy: AppSettings =
            serde_json::from_str(r#"{"autoConnect":true,"defaultTarget":"local"}"#).unwrap();
        assert_eq!(legacy.data_dir_mode, DataDirMode::Shared);
        assert!(legacy.host_data_dir_modes.is_empty());
        assert_eq!(legacy.effective_data_dir_mode("local"), DataDirMode::Shared);
        assert_eq!(
            legacy.effective_data_dir_mode("wsl:Ubuntu-24.04"),
            DataDirMode::Shared
        );

        let mut custom = legacy;
        custom
            .host_data_dir_modes
            .insert("wsl:Ubuntu-24.04".into(), DataDirMode::Isolated);
        assert_eq!(custom.effective_data_dir_mode("local"), DataDirMode::Shared);
        assert_eq!(
            custom.effective_data_dir_mode("wsl:Ubuntu-24.04"),
            DataDirMode::Isolated
        );
    }
}
