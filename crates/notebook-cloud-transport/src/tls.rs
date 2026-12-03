//! Shared post-quantum-capable TLS configuration for outbound cloud connections.
//!
//! Uses `rustls` backed by `aws-lc-rs` with `prefer-post-quantum` so outbound
//! TLS 1.3 handshakes offer `X25519MLKEM768` first, including on Linux
//! containers (such as Debian Bookworm OpenSSL 3.0) whose `native-tls` stack
//! lacks ML-KEM. Certificate validation delegates to the OS trust store via
//! `rustls-platform-verifier`, preserving enterprise and custom root CAs.

use std::sync::Arc;

use rustls::ClientConfig;
use rustls_platform_verifier::BuilderVerifierExt;
use tokio_tungstenite::Connector;

/// Builds a `rustls::ClientConfig` using `aws-lc-rs` (`X25519MLKEM768` first),
/// explicit HTTP/1.1 ALPN (matching workspace HTTP/1.1 `reqwest` and RFC 6455
/// WebSocket upgrades), and native OS certificate verification.
pub fn cloud_rustls_client_config() -> std::io::Result<ClientConfig> {
    let provider = Arc::new(rustls::crypto::aws_lc_rs::default_provider());
    let mut config = ClientConfig::builder_with_provider(provider)
        .with_safe_default_protocol_versions()
        .map_err(|e| std::io::Error::other(format!("configure TLS protocol versions: {e}")))?
        .with_platform_verifier()
        .map_err(|e| {
            std::io::Error::other(format!(
                "configure platform TLS verifier (ensure system CA certificates or SSL_CERT_FILE are available): {e}"
            ))
        })?
        .with_no_client_auth();
    config.alpn_protocols = vec![b"http/1.1".to_vec()];
    Ok(config)
}

/// Builds a `tokio-tungstenite` TLS connector backed by [`cloud_rustls_client_config`].
pub fn cloud_ws_connector() -> std::io::Result<Connector> {
    Ok(Connector::Rustls(Arc::new(cloud_rustls_client_config()?)))
}

#[cfg(test)]
mod tests {
    use super::*;
    use rustls::NamedGroup;

    #[test]
    fn cloud_tls_config_prefers_x25519_mlkem768_with_aws_lc_rs() {
        let config = cloud_rustls_client_config().expect("build cloud rustls config");
        let kx_groups: Vec<NamedGroup> = config
            .crypto_provider()
            .kx_groups
            .iter()
            .map(|group| group.name())
            .collect();
        assert_eq!(
            kx_groups.first().copied(),
            Some(NamedGroup::X25519MLKEM768),
            "X25519MLKEM768 must be the first offered key exchange group (got {kx_groups:?})"
        );
        assert_eq!(config.alpn_protocols, vec![b"http/1.1".to_vec()]);
    }

    #[test]
    fn cloud_ws_connector_uses_rustls() {
        let connector = cloud_ws_connector().expect("build cloud ws connector");
        assert!(matches!(connector, Connector::Rustls(_)));
    }
}
