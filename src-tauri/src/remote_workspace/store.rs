//! Atomic 0600 persistence for AntiCode Remote Workspace host config,
//! trusted clients, saved remote host profiles (company side), and optional handoff snapshot.

use super::protocol::{DEFAULT_REMOTE_PORT, PROTOCOL_VERSION, WorkspaceHandoffSnapshot};
use crate::mobile_link::pairing::default_host_device_name;
use anyhow::{Context, Result};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use tokio::fs;
use uuid::Uuid;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RemoteHostConfig {
    #[serde(default)]
    pub enabled: bool,
    #[serde(default = "default_port")]
    pub port: u16,
    #[serde(default = "default_bind_host")]
    pub bind_host: String,
    #[serde(default)]
    pub public_address: String,
    #[serde(default)]
    pub host_name: String,
    #[serde(default = "default_true")]
    pub allow_snapshot_handoff: bool,
}

fn default_port() -> u16 {
    DEFAULT_REMOTE_PORT
}

fn default_bind_host() -> String {
    "0.0.0.0".to_owned()
}

fn default_true() -> bool {
    true
}

impl Default for RemoteHostConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            port: DEFAULT_REMOTE_PORT,
            bind_host: default_bind_host(),
            public_address: String::new(),
            host_name: String::new(),
            allow_snapshot_handoff: true,
        }
    }
}

impl RemoteHostConfig {
    pub fn normalized(mut self) -> Self {
        if self.port < 1024 {
            self.port = DEFAULT_REMOTE_PORT;
        }
        let bind = self.bind_host.trim();
        self.bind_host = if matches!(bind, "0.0.0.0" | "127.0.0.1" | "::") {
            bind.to_owned()
        } else {
            default_bind_host()
        };
        self.public_address = self.public_address.trim().to_owned();
        self.host_name = self.host_name.trim().chars().take(64).collect();
        self
    }

    pub fn effective_host_name(&self) -> String {
        if !self.host_name.trim().is_empty() {
            return self.host_name.trim().to_owned();
        }
        default_host_device_name()
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TrustedClientDevice {
    pub id: String,
    pub name: String,
    pub system: String,
    /// SHA-256 hex digest of the issued device token (never stored in plaintext).
    pub token_hash: String,
    pub paired_at_ms: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_seen_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_ip: Option<String>,
}

/// Company-side saved connection profile to a remote home AntiCode host.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SavedRemoteProfile {
    pub id: String,
    pub host_id: String,
    pub name: String,
    pub address: String,
    pub fingerprint: String,
    pub client_id: String,
    pub token: String,
    pub last_connected_ms: u64,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase")]
pub enum RemoteStartupMode {
    #[default]
    Ask,
    Last,
    Local,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PersistedRemoteWorkspace {
    pub version: u32,
    pub host_id: String,
    pub host_config: RemoteHostConfig,
    #[serde(default)]
    pub trusted_clients: Vec<TrustedClientDevice>,
    #[serde(default)]
    pub saved_profiles: Vec<SavedRemoteProfile>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub handoff_snapshot: Option<WorkspaceHandoffSnapshot>,
    #[serde(default)]
    pub startup_mode: RemoteStartupMode,
    /// `"local"` or a saved profile id indicating the last explicitly selected environment.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_target: Option<String>,
}

impl Default for PersistedRemoteWorkspace {
    fn default() -> Self {
        Self {
            version: PROTOCOL_VERSION,
            host_id: Uuid::new_v4().to_string(),
            host_config: RemoteHostConfig::default(),
            trusted_clients: Vec::new(),
            saved_profiles: Vec::new(),
            handoff_snapshot: None,
            startup_mode: RemoteStartupMode::Ask,
            last_target: None,
        }
    }
}

pub fn store_path(config_dir: &Path) -> PathBuf {
    config_dir.join("remote_workspace.json")
}

pub async fn load_store(config_dir: &Path) -> Result<PersistedRemoteWorkspace> {
    let path = store_path(config_dir);
    match fs::read(&path).await {
        Ok(bytes) => {
            if let Ok(mut parsed) = serde_json::from_slice::<PersistedRemoteWorkspace>(&bytes) {
                if parsed.host_id.trim().is_empty() {
                    parsed.host_id = Uuid::new_v4().to_string();
                }
                parsed.host_config = parsed.host_config.normalized();
                return Ok(parsed);
            }
            let fresh = PersistedRemoteWorkspace::default();
            save_store(config_dir, &fresh).await?;
            Ok(fresh)
        }
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            let fresh = PersistedRemoteWorkspace::default();
            save_store(config_dir, &fresh).await?;
            Ok(fresh)
        }
        Err(err) => Err(err).context("Reading remote_workspace.json"),
    }
}

pub async fn save_store(config_dir: &Path, data: &PersistedRemoteWorkspace) -> Result<()> {
    fs::create_dir_all(config_dir).await?;
    let path = store_path(config_dir);
    let tmp = path.with_extension(format!("{}.tmp", Uuid::new_v4()));
    let bytes = serde_json::to_vec_pretty(data)?;
    fs::write(&tmp, bytes).await?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o600)).await;
    }
    #[cfg(not(unix))]
    if fs::try_exists(&path).await.unwrap_or(false) {
        let _ = fs::remove_file(&path).await;
    }
    if let Err(err) = fs::rename(&tmp, &path).await {
        let _ = fs::remove_file(&tmp).await;
        return Err(err.into());
    }
    Ok(())
}
