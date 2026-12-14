use anyhow::{Context, Result, bail};
use russh::{client, keys};
use serde::Serialize;
use std::{
    borrow::Cow,
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};
use tokio::{fs, process::Command};

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Host {
    pub alias: String,
    pub hostname: String,
    pub user: String,
    pub port: u16,
    #[serde(skip)]
    pub identities: Vec<PathBuf>,
}

pub struct Settings {
    pub host: Host,
    known_hosts: Vec<PathBuf>,
    host_key_name: Option<String>,
    #[cfg(unix)]
    identities_only: bool,
    #[cfg(unix)]
    identity_agent: Option<PathBuf>,
    proxy: bool,
}

fn hidden_command(program: &str) -> Command {
    #[allow(unused_mut)]
    let mut command = Command::new(program);
    #[cfg(windows)]
    {
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        command.creation_flags(CREATE_NO_WINDOW);
    }
    command
}

fn home() -> Result<PathBuf> {
    std::env::home_dir().context("Could not find your home directory")
}

fn aliases(config: &str) -> Vec<String> {
    let mut aliases = Vec::new();
    for line in config.trim_start_matches('\u{feff}').lines() {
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
    Some(
        if let Some(rest) = expanded
            .strip_prefix("~/")
            .or_else(|| expanded.strip_prefix("~\\"))
        {
            home.join(rest)
        } else {
            home.join(expanded)
        },
    )
}

#[cfg(unix)]
fn agent_socket(
    configured: Option<&str>,
    environment: impl FnOnce(&str) -> Option<PathBuf>,
) -> Option<PathBuf> {
    match configured {
        None | Some("SSH_AUTH_SOCK") => environment("SSH_AUTH_SOCK"),
        Some(value) if value.eq_ignore_ascii_case("none") => None,
        Some(value) => match value.strip_prefix('$') {
            Some(name)
                if !name.is_empty()
                    && name
                        .bytes()
                        .all(|ch| ch.is_ascii_alphanumeric() || ch == b'_') =>
            {
                environment(name)
            }
            _ => Some(PathBuf::from(value)),
        },
    }
}

async fn settings(home: PathBuf, alias: &str) -> Result<Settings> {
    let output = hidden_command("ssh")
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
    let mut host = Host {
        alias: alias.to_owned(),
        hostname: get("hostname").context("Missing SSH hostname")?.to_owned(),
        user: get("user").context("Missing SSH username")?.to_owned(),
        port: get("port").context("Missing SSH port")?.parse()?,
        identities: Vec::new(),
    };
    let local_user = std::env::var("USER")
        .or_else(|_| std::env::var("USERNAME"))
        .unwrap_or_default();
    let resolve = |value: &str| resolve_path(&home, value, &host, &local_user);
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
    #[cfg(unix)]
    let identity_agent = agent_socket(get("identityagent"), |name| {
        std::env::var_os(name).map(PathBuf::from)
    });
    host.identities = identities;
    Ok(Settings {
        host,
        known_hosts,
        host_key_name: get("hostkeyalias")
            .filter(|val| *val != "none")
            .map(str::to_owned),
        #[cfg(unix)]
        identities_only: get("identitiesonly") == Some("yes"),
        #[cfg(unix)]
        identity_agent,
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
    keys: Vec<HostKey>,
}

struct HostKey {
    key: keys::PublicKey,
    revoked: bool,
}

fn preferred_host_keys(pinned: impl Iterator<Item = keys::Algorithm>) -> russh::Preferred {
    let mut preferred = russh::Preferred::default();
    let pinned: Vec<_> = pinned.collect();
    if !pinned.is_empty() {
        preferred.key = Cow::Owned(
            preferred
                .key
                .iter()
                .filter(|algorithm| {
                    pinned.iter().any(|pin| {
                        pin == *algorithm
                            || matches!(pin, keys::Algorithm::Rsa { .. })
                                && matches!(algorithm, keys::Algorithm::Rsa { .. })
                    })
                })
                .cloned()
                .collect(),
        );
    }
    preferred
}

fn parse_host_keys(matches: &str) -> Result<Vec<HostKey>> {
    matches
        .lines()
        .filter_map(|line| {
            let mut fields = line.split_whitespace();
            let revoked = match fields.next()? {
                "@revoked" => {
                    fields.next()?;
                    true
                }
                token if token.starts_with('#') || token.starts_with('@') => return None,
                _ => false,
            };
            fields.next()?;
            Some(keys::parse_public_key_base64(fields.next()?).map(|key| HostKey { key, revoked }))
        })
        .collect::<Result<_, _>>()
        .context("Reading SSH host keys from known_hosts")
}

async fn host_keys(name: &str, port: u16, paths: &[PathBuf]) -> Result<Vec<HostKey>> {
    let host = if port == 22 {
        name.to_owned()
    } else {
        format!("[{name}]:{port}")
    };
    let mut keys = Vec::new();
    for path in paths {
        match fs::metadata(path).await {
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => continue,
            result => {
                result.with_context(|| format!("Reading {}", path.display()))?;
            }
        }
        let output = hidden_command("ssh-keygen")
            .args(["-F", &host, "-f"])
            .arg(path)
            .kill_on_drop(true)
            .output()
            .await
            .context("OpenSSH ssh-keygen is required to read known_hosts")?;
        if !output.status.success()
            && (output.status.code() != Some(1) || !output.stderr.is_empty())
        {
            bail!(
                "Could not search {}: {}",
                path.display(),
                String::from_utf8_lossy(&output.stderr).trim()
            );
        }
        keys.extend(parse_host_keys(&String::from_utf8_lossy(&output.stdout))?);
    }
    Ok(keys)
}

impl VerifyHost {
    fn verify_key(&self, key: &keys::PublicKey) -> Result<bool> {
        if self
            .keys
            .iter()
            .any(|entry| entry.revoked && entry.key.key_data() == key.key_data())
        {
            bail!("Revoked SSH host key for {}.", self.name);
        }
        let mut pinned_algorithm = false;
        for entry in self.keys.iter().filter(|entry| !entry.revoked) {
            if entry.key.algorithm() == key.algorithm() {
                if entry.key.key_data() == key.key_data() {
                    return Ok(true);
                }
                pinned_algorithm = true;
            }
        }
        if pinned_algorithm {
            bail!("SSH host key did not match known_hosts for {}.", self.name);
        }
        bail!(
            "Untrusted SSH host key for {}. Verify the fingerprint with your administrator, then connect with OpenSSH first.",
            self.name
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

pub async fn configured_host(alias: &str) -> Result<Settings> {
    let (home, aliases) = configured().await?;
    if !aliases.iter().any(|name| name == alias) {
        bail!("Host is no longer listed in ~/.ssh/config.");
    }
    settings(home, alias).await
}

fn public_identity_path(path: &Path) -> PathBuf {
    let mut public_path = path.as_os_str().to_os_string();
    if path.extension().is_none_or(|extension| extension != "pub") {
        public_path.push(".pub");
    }
    public_path.into()
}

pub async fn connect(settings: Settings) -> Result<client::Handle<VerifyHost>> {
    let host = settings.host;
    if settings.proxy {
        bail!("ProxyJump and ProxyCommand are not supported in this version.");
    }
    let port = if settings.host_key_name.is_some() {
        22
    } else {
        host.port
    };
    let name = settings
        .host_key_name
        .unwrap_or_else(|| host.hostname.clone());
    let keys = host_keys(&name, port, &settings.known_hosts).await?;
    let preferred = preferred_host_keys(
        keys.iter()
            .filter(|entry| !entry.revoked)
            .map(|entry| entry.key.algorithm()),
    );
    let verifier = VerifyHost { name, keys };
    let config = client::Config {
        keepalive_interval: Some(Duration::from_secs(25)),
        preferred,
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
    for path in &host.identities {
        if let Ok(key) = keys::load_secret_key(path, None) {
            let key = keys::PrivateKeyWithHashAlg::new(Arc::new(key), rsa_hash);
            if ssh.authenticate_publickey(&host.user, key).await?.success() {
                return Ok(ssh);
            }
        }
        if let Ok(key) = keys::load_public_key(public_identity_path(path)) {
            allowed_agent_keys.push(key);
        }
    }
    #[cfg(unix)]
    if let Some(socket) = settings.identity_agent
        && let Ok(mut agent) = keys::agent::client::AgentClient::connect_uds(socket).await
    {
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
    fn parses_utf8_bom_ssh_config() {
        assert_eq!(aliases("\u{feff}Host demo-box\n  HostName 127.0.0.1\n"), ["demo-box"]);
    }

    #[test]
    fn preserves_an_explicit_public_identity_path() {
        assert_eq!(
            public_identity_path(Path::new("key.pub")),
            Path::new("key.pub")
        );
        assert_eq!(
            public_identity_path(Path::new("key.pem")),
            Path::new("key.pem.pub")
        );
    }

    #[test]
    fn rsa_pins_limit_negotiation_to_rsa_including_sha2() {
        let default = russh::Preferred::default();
        let preferred = preferred_host_keys(std::iter::once(keys::Algorithm::Rsa { hash: None }));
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
        assert_eq!(preferred_host_keys(std::iter::empty()).key, default.key);
    }

    #[cfg(unix)]
    #[test]
    fn configured_agent_socket_overrides_environment() {
        let socket = |configured| {
            agent_socket(configured, |name| {
                (name == "SSH_AUTH_SOCK").then(|| "/tmp/env-agent".into())
            })
        };
        assert_eq!(
            socket(Some("/home/me/custom")),
            Some("/home/me/custom".into())
        );
        assert_eq!(socket(Some("none")), None);
        assert_eq!(socket(Some("SSH_AUTH_SOCK")), Some("/tmp/env-agent".into()));
        assert_eq!(
            socket(Some("$SSH_AUTH_SOCK")),
            Some("/tmp/env-agent".into())
        );
        assert_eq!(socket(None), Some("/tmp/env-agent".into()));
        assert_eq!(socket(Some("$MISSING_AGENT")), None);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn expands_identity_agent_environment_variables() {
        let home_socket = home().unwrap().join("custom");
        for (value, expected) in [
            ("$WORK_AGENT", Path::new("/tmp/agent%work")),
            ("${WORK_AGENT}", Path::new("/tmp/agent%work")),
            ("~/custom", home_socket.as_path()),
        ] {
            let output = Command::new("ssh")
                .args([
                    "-G",
                    "-F",
                    "/dev/null",
                    "-o",
                    &format!("IdentityAgent={value}"),
                    "example",
                ])
                .env("WORK_AGENT", "/tmp/agent%work")
                .output()
                .await
                .unwrap();
            assert!(output.status.success());
            let config = String::from_utf8(output.stdout).unwrap();
            let configured = config
                .lines()
                .find_map(|line| line.strip_prefix("identityagent "));
            assert_eq!(
                agent_socket(configured, |name| {
                    (name == "WORK_AGENT").then(|| "/tmp/agent%work".into())
                }),
                Some(expected.to_owned()),
                "{value}"
            );
        }
    }

    #[tokio::test]
    async fn accepts_any_matching_host_key_pin() {
        let wildcard = "AAAAC3NzaC1lZDI1NTE5AAAAIAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
        let exact = "AAAAC3NzaC1lZDI1NTE5AAAAIAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAB";
        let directory = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        fs::create_dir(&directory).await.unwrap();
        let path = directory.join("known_hosts");
        fs::write(
            &path,
            format!("*.example ssh-ed25519 {wildcard}\ndev.example ssh-ed25519 {exact}\n"),
        )
        .await
        .unwrap();
        let keys = host_keys("dev.example", 22, &[path]).await.unwrap();
        fs::remove_dir_all(directory).await.unwrap();
        assert_eq!(keys.len(), 2);
        let verifier = VerifyHost {
            name: "dev.example".into(),
            keys,
        };
        for encoded in [exact, wildcard] {
            let key = keys::parse_public_key_base64(encoded).unwrap();
            assert!(verifier.verify_key(&key).unwrap());
        }
        let unknown = keys::parse_public_key_base64(
            "AAAAC3NzaC1lZDI1NTE5AAAAIAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAC",
        )
        .unwrap();
        assert!(
            verifier
                .verify_key(&unknown)
                .unwrap_err()
                .to_string()
                .contains("did not match known_hosts")
        );
    }

    #[tokio::test]
    async fn revoked_host_key_overrides_an_ordinary_pin() {
        let encoded = "AAAAC3NzaC1lZDI1NTE5AAAAIAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
        let key = keys::parse_public_key_base64(encoded).unwrap();
        let directory = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        fs::create_dir(&directory).await.unwrap();
        let path = directory.join("known_hosts");
        fs::write(&path, format!("other ssh-ed25519 {encoded}\n[example]:2222 ssh-ed25519 {encoded}\n@revoked [example]:2222 ssh-ed25519 {encoded}\n")).await.unwrap();
        let keys = host_keys("example", 2222, &[path]).await.unwrap();
        fs::remove_dir_all(directory).await.unwrap();
        assert_eq!(keys.len(), 2);
        let verifier = VerifyHost {
            name: "example".into(),
            keys,
        };
        assert!(
            verifier
                .verify_key(&key)
                .unwrap_err()
                .to_string()
                .contains("Revoked")
        );
    }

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
