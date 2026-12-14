use anyhow::{Context, Result, bail};
use russh::{client, keys};
use serde::Serialize;
use std::{
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};
use tokio::{fs, process::Command};

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Host {
    pub alias: String,
    pub hostname: String,
    pub user: String,
    pub port: u16,
}

struct Settings {
    host: Host,
    identities: Vec<PathBuf>,
    known_hosts: Vec<PathBuf>,
    host_key_name: Option<String>,
    identities_only: bool,
    proxy: bool,
}

fn home() -> Result<PathBuf> {
    std::env::home_dir().context("Could not find your home directory")
}

fn aliases(config: &str) -> Vec<String> {
    let mut aliases = Vec::new();
    for line in config.lines() {
        let Ok(tokens) = shell_words::split(line.trim()) else {
            continue;
        };
        let Some((keyword, patterns)) = tokens.split_first() else {
            continue;
        };
        let (keyword, first) = keyword.split_once('=').unwrap_or((keyword, ""));
        if !keyword.eq_ignore_ascii_case("Host") {
            continue;
        }
        for alias in std::iter::once(first).chain(patterns.iter().map(String::as_str)) {
            if !alias.is_empty()
                && !alias.starts_with('-')
                && !alias
                    .chars()
                    .any(|c| matches!(c, '!' | '*' | '?' | '#' | '=') || c.is_whitespace())
                && !aliases.iter().any(|seen| seen == alias)
            {
                aliases.push(alias.to_owned());
            }
        }
    }
    aliases
}

fn resolve_path(home: &Path, value: &str, host: &Host, local_user: &str) -> Option<PathBuf> {
    if value.eq_ignore_ascii_case("none") {
        return None;
    }
    let home_text = home.to_string_lossy();
    let mut expanded = String::new();
    let mut chars = value.chars();
    while let Some(ch) = chars.next() {
        if ch == '%' {
            match chars.next()? {
                '%' => expanded.push('%'),
                'd' => expanded.push_str(&home_text),
                'h' => expanded.push_str(&host.hostname),
                'n' => expanded.push_str(&host.alias),
                'p' => expanded.push_str(&host.port.to_string()),
                'r' => expanded.push_str(&host.user),
                'u' => expanded.push_str(local_user),
                _ => return None,
            }
        } else {
            expanded.push(ch);
        }
    }
    Some(if let Some(rest) = expanded.strip_prefix("~/") {
        home.join(rest)
    } else {
        home.join(expanded)
    })
}

async fn settings(home: PathBuf, alias: &str) -> Result<Settings> {
    let output = Command::new("ssh")
        .args(["-G", "--", alias])
        .kill_on_drop(true)
        .output()
        .await
        .context("OpenSSH is required to read SSH configuration")?;
    if !output.status.success() {
        bail!(
            "OpenSSH could not resolve {alias}: {}",
            String::from_utf8_lossy(&output.stderr).trim()
        );
    }
    let config = String::from_utf8(output.stdout)?;
    let lines: Vec<_> = config
        .lines()
        .filter_map(|line| line.split_once(' '))
        .collect();
    let get = |keyword| {
        lines
            .iter()
            .find_map(|&(key, val)| (key == keyword).then_some(val))
    };
    let host = Host {
        alias: alias.to_owned(),
        hostname: get("hostname").context("Missing SSH hostname")?.to_owned(),
        user: get("user").context("Missing SSH username")?.to_owned(),
        port: get("port").context("Missing SSH port")?.parse()?,
    };
    let local_user = std::env::var("USER").unwrap_or_default();
    let resolve = |value| resolve_path(&home, value, &host, &local_user);
    let identities = lines
        .iter()
        .filter(|(key, _)| *key == "identityfile")
        .filter_map(|(_, val)| resolve(val))
        .collect();
    let known_hosts = ["userknownhostsfile", "globalknownhostsfile"]
        .into_iter()
        .filter_map(get)
        .flat_map(str::split_whitespace)
        .filter_map(resolve)
        .collect();
    Ok(Settings {
        host,
        identities,
        known_hosts,
        host_key_name: get("hostkeyalias")
            .filter(|val| *val != "none")
            .map(str::to_owned),
        identities_only: get("identitiesonly") == Some("yes"),
        proxy: ["proxyjump", "proxycommand"]
            .into_iter()
            .any(|key| get(key).is_some_and(|value| value != "none")),
    })
}

async fn configured() -> Result<(PathBuf, Vec<String>)> {
    let home = home()?;
    let config = match fs::read_to_string(home.join(".ssh/config")).await {
        Ok(config) => config,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => String::new(),
        Err(err) => return Err(err).context("Reading ~/.ssh/config"),
    };
    Ok((home, aliases(&config)))
}

pub async fn hosts() -> Result<Vec<Host>> {
    let (home, aliases) = configured().await?;
    let mut hosts = Vec::new();
    for alias in aliases {
        hosts.push(settings(home.clone(), &alias).await?.host);
    }
    Ok(hosts)
}

pub struct VerifyHost {
    name: String,
    port: u16,
    files: Vec<PathBuf>,
}

impl client::Handler for VerifyHost {
    type Error = anyhow::Error;

    async fn check_server_key(&mut self, key: &keys::PublicKeyOrCertificate) -> Result<bool> {
        let keys::PublicKeyOrCertificate::PublicKey { key, .. } = key else {
            bail!("SSH host certificates are not supported in this version.");
        };
        let mut verified = false;
        for path in &self.files {
            verified |= keys::known_hosts::check_known_hosts_path(&self.name, self.port, key, path)
                .context("SSH host key did not match known_hosts")?;
        }
        if !verified {
            bail!(
                "Untrusted SSH host key for {}. Verify the fingerprint with your administrator, then connect with OpenSSH first.",
                self.name
            );
        }
        Ok(true)
    }
}

pub async fn connect(alias: &str) -> Result<client::Handle<VerifyHost>> {
    let (home, aliases) = configured().await?;
    if !aliases.iter().any(|name| name == alias) {
        bail!("Host is no longer listed in ~/.ssh/config.");
    }
    let settings = settings(home, alias).await?;
    let host = settings.host;
    if settings.proxy {
        bail!("ProxyJump and ProxyCommand are not supported in this version.");
    }
    let verifier = VerifyHost {
        port: if settings.host_key_name.is_some() {
            22
        } else {
            host.port
        },
        name: settings
            .host_key_name
            .unwrap_or_else(|| host.hostname.clone()),
        files: settings.known_hosts,
    };
    let config = client::Config {
        keepalive_interval: Some(Duration::from_secs(25)),
        ..Default::default()
    };
    let mut ssh = client::connect(
        Arc::new(config),
        (host.hostname.as_str(), host.port),
        verifier,
    )
    .await
    .with_context(|| format!("Connecting to {}", host.alias))?;
    let rsa_hash = ssh.best_supported_rsa_hash().await?.flatten();
    let mut allowed_agent_keys = Vec::new();
    for path in &settings.identities {
        if let Ok(key) = keys::load_secret_key(path, None) {
            let key = keys::PrivateKeyWithHashAlg::new(Arc::new(key), rsa_hash);
            if ssh.authenticate_publickey(&host.user, key).await?.success() {
                return Ok(ssh);
            }
        }
        let mut public_path = path.as_os_str().to_os_string();
        public_path.push(".pub");
        if let Ok(key) = keys::load_public_key(PathBuf::from(public_path)) {
            allowed_agent_keys.push(key);
        }
    }
    #[cfg(unix)]
    if let Ok(mut agent) = keys::agent::client::AgentClient::connect_env().await {
        for key in agent
            .request_identities()
            .await?
            .into_iter()
            .map(|identity| identity.public_key().into_owned())
        {
            if (!settings.identities_only || allowed_agent_keys.contains(&key))
                && ssh
                    .authenticate_publickey_with(&host.user, key, rsa_hash, &mut agent)
                    .await
                    .is_ok_and(|result| result.success())
            {
                return Ok(ssh);
            }
        }
    }
    bail!(
        "SSH login for {} failed. Configure an IdentityFile or unlock your key with ssh-agent.",
        host.alias
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lists_only_explicit_hosts_once() {
        assert_eq!(
            aliases(
                "Host * !hidden dev another\n HostName ignored\nHOST=dev\nHost staging\nHost    # note"
            ),
            ["dev", "another", "staging"]
        );
    }
}
