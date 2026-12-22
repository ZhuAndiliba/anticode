//! TLS 1.3 self-signed certificate generation, SHA-256 fingerprint pinning,
//! constant-time token hashing, and Crockford Base32 one-time pairing codes.

use anyhow::{Context, Result, bail};
use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use rcgen::{CertificateParams, DnType, KeyPair, SanType};
use rustls::{
    ClientConfig, DigitallySignedStruct, Error as TlsError, ServerConfig, SignatureScheme,
    client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier},
    crypto::{CryptoProvider, verify_tls12_signature, verify_tls13_signature},
    pki_types::{CertificateDer, PrivateKeyDer, PrivatePkcs8KeyDer, ServerName, UnixTime},
};
use sha2::{Digest, Sha256};
use std::{
    path::Path,
    sync::{Arc, Mutex},
};
use tokio::fs;
use tokio_rustls::{TlsAcceptor, TlsConnector};

const BASE32_ALPHABET: &[u8] = b"0123456789ABCDEFGHJKMNPQRSTVWXYZ";

pub fn random_token_b64() -> Result<String> {
    let mut bytes = [0u8; 32];
    getrandom::fill(&mut bytes).map_err(|e| anyhow::anyhow!("CSPRNG failed: {e}"))?;
    Ok(URL_SAFE_NO_PAD.encode(bytes))
}

pub fn generate_pairing_code() -> Result<String> {
    let mut bytes = [0u8; 8];
    getrandom::fill(&mut bytes).map_err(|e| anyhow::anyhow!("CSPRNG failed: {e}"))?;
    let mut chars = Vec::with_capacity(8);
    for &b in &bytes {
        chars.push(BASE32_ALPHABET[(b as usize) % BASE32_ALPHABET.len()] as char);
    }
    Ok(format!(
        "{}-{}",
        chars[..4].iter().collect::<String>(),
        chars[4..].iter().collect::<String>()
    ))
}

pub fn normalize_pairing_code(raw: &str) -> String {
    raw.trim()
        .chars()
        .filter(|c| c.is_ascii_alphanumeric())
        .map(|c| c.to_ascii_uppercase())
        .collect()
}

pub fn sha256_hex(data: &[u8]) -> String {
    let digest = Sha256::digest(data);
    let mut out = String::with_capacity(64);
    for &b in &digest {
        use std::fmt::Write as _;
        let _ = write!(&mut out, "{b:02x}");
    }
    out
}

pub fn cert_fingerprint_display(cert_der: &[u8]) -> String {
    let digest = Sha256::digest(cert_der);
    digest
        .as_chunks::<2>()
        .0
        .iter()
        .map(|pair| format!("{:02X}{:02X}", pair[0], pair[1]))
        .collect::<Vec<_>>()
        .join(" ")
}

pub fn normalize_fingerprint(raw: &str) -> String {
    raw.trim()
        .chars()
        .filter(|c| c.is_ascii_hexdigit())
        .map(|c| c.to_ascii_uppercase())
        .collect()
}

pub fn constant_time_eq_str(a: &str, b: &str) -> bool {
    let ba = a.as_bytes();
    let bb = b.as_bytes();
    if ba.len() != bb.len() {
        return false;
    }
    let mut diff = 0u8;
    for (&x, &y) in ba.iter().zip(bb.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

#[derive(Clone)]
pub struct HostTlsIdentity {
    pub cert_der: Vec<u8>,
    pub key_der: Vec<u8>,
    pub fingerprint: String,
}

pub async fn load_or_create_host_tls(config_dir: &Path) -> Result<HostTlsIdentity> {
    let cert_path = config_dir.join("remote_workspace_cert.der");
    let key_path = config_dir.join("remote_workspace_key.der");
    if let (Ok(cert_der), Ok(key_der)) = (fs::read(&cert_path).await, fs::read(&key_path).await)
        && !cert_der.is_empty()
        && !key_der.is_empty()
    {
        let fingerprint = cert_fingerprint_display(&cert_der);
        return Ok(HostTlsIdentity {
            cert_der,
            key_der,
            fingerprint,
        });
    }

    let mut params = CertificateParams::new(vec!["anticode.local".to_owned(), "localhost".to_owned()])?;
    params
        .distinguished_name
        .push(DnType::CommonName, "AntiCode Remote Workspace");
    params.subject_alt_names.push(SanType::IpAddress(
        std::net::IpAddr::V4(std::net::Ipv4Addr::LOCALHOST),
    ));
    let key_pair = KeyPair::generate()?;
    let cert = params.self_signed(&key_pair)?;
    let cert_der = cert.der().to_vec();
    let key_der = key_pair.serialize_der();

    fs::create_dir_all(config_dir).await?;
    fs::write(&cert_path, &cert_der).await?;
    fs::write(&key_path, &key_der).await?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(&key_path, std::fs::Permissions::from_mode(0o600)).await;
    }

    let fingerprint = cert_fingerprint_display(&cert_der);
    Ok(HostTlsIdentity {
        cert_der,
        key_der,
        fingerprint,
    })
}

#[allow(deprecated)]
fn ring_provider() -> Arc<CryptoProvider> {
    Arc::new(rustls::crypto::ring::default_provider())
}

pub fn build_tls_acceptor(identity: &HostTlsIdentity) -> Result<TlsAcceptor> {
    let provider = ring_provider();
    let certs = vec![CertificateDer::from(identity.cert_der.clone())];
    let key = PrivateKeyDer::Pkcs8(PrivatePkcs8KeyDer::from(identity.key_der.clone()));
    let config = ServerConfig::builder_with_provider(provider)
        .with_safe_default_protocol_versions()
        .context("Selecting TLS versions")?
        .with_no_client_auth()
        .with_single_cert(certs, key)
        .context("Building TLS server config")?;
    Ok(TlsAcceptor::from(Arc::new(config)))
}

#[derive(Debug)]
struct FingerprintVerifier {
    expected_hex: Option<String>,
    observed: Arc<Mutex<Option<String>>>,
    provider: Arc<CryptoProvider>,
}

impl ServerCertVerifier for FingerprintVerifier {
    fn verify_server_cert(
        &self,
        end_entity: &CertificateDer<'_>,
        _intermediates: &[CertificateDer<'_>],
        _server_name: &ServerName<'_>,
        _ocsp_response: &[u8],
        _now: UnixTime,
    ) -> std::result::Result<ServerCertVerified, TlsError> {
        let display = cert_fingerprint_display(end_entity.as_ref());
        let actual_hex = normalize_fingerprint(&display);
        if let Ok(mut guard) = self.observed.lock() {
            *guard = Some(display);
        }
        if let Some(ref expected) = self.expected_hex
            && !constant_time_eq_str(expected, &actual_hex)
        {
            return Err(TlsError::General(format!(
                "Remote AntiCode certificate fingerprint mismatch (expected {expected}, got {actual_hex})"
            )));
        }
        Ok(ServerCertVerified::assertion())
    }

    fn verify_tls12_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> std::result::Result<HandshakeSignatureValid, TlsError> {
        verify_tls12_signature(message, cert, dss, &self.provider.signature_verification_algorithms)
    }

    fn verify_tls13_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> std::result::Result<HandshakeSignatureValid, TlsError> {
        verify_tls13_signature(message, cert, dss, &self.provider.signature_verification_algorithms)
    }

    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.provider
            .signature_verification_algorithms
            .supported_schemes()
    }
}

pub fn build_pinned_tls_connector(
    expected_fingerprint: Option<&str>,
) -> Result<(TlsConnector, Arc<Mutex<Option<String>>>)> {
    let provider = ring_provider();
    let observed = Arc::new(Mutex::new(None));
    let expected_hex = expected_fingerprint
        .map(normalize_fingerprint)
        .filter(|s| !s.is_empty());
    if let Some(ref hex) = expected_hex
        && hex.len() != 64
    {
        bail!("证书指纹格式无效，需要完整的 SHA-256 指纹。");
    }
    let verifier = Arc::new(FingerprintVerifier {
        expected_hex,
        observed: Arc::clone(&observed),
        provider: Arc::clone(&provider),
    });
    let config = ClientConfig::builder_with_provider(provider)
        .with_safe_default_protocol_versions()
        .context("Selecting client TLS versions")?
        .dangerous()
        .with_custom_certificate_verifier(verifier)
        .with_no_client_auth();
    Ok((TlsConnector::from(Arc::new(config)), observed))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pairing_code_and_fingerprint_normalization_work() {
        let code = generate_pairing_code().unwrap();
        assert_eq!(code.len(), 9);
        assert_eq!(&code[4..5], "-");
        assert_eq!(normalize_pairing_code(&code.to_lowercase()).len(), 8);

        let fp = cert_fingerprint_display(b"test-cert-der");
        assert_eq!(normalize_fingerprint(&fp).len(), 64);
        assert!(constant_time_eq_str("abc", "abc"));
        assert!(!constant_time_eq_str("abc", "abd"));
    }
}
