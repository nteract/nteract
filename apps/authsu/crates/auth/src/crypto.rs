//! Platform crypto port for CSPRNG and P-256 curve validation.
//!
//! In WASM (`workerd`), implemented by `authsu-worker` over `node:crypto`
//! (`randomBytes` and `createPublicKey`). On native hosts (`cargo test`),
//! [`HostCrypto`] uses `getrandom` and `p256` directly.

use thiserror::Error;

/// Failure returned by a [`Crypto`] port implementation.
#[derive(Debug, Clone, PartialEq, Eq, Error)]
#[error("crypto error: {0}")]
pub struct CryptoError(pub String);

/// Asynchronous-free platform cryptography operations provided by the host.
pub trait Crypto {
    /// Fill and return 32 cryptographically secure random bytes.
    fn random_nonce(&self) -> Result<[u8; 32], CryptoError>;

    /// Verify that `(x, y)` encodes a valid uncompressed point on curve P-256.
    ///
    /// Rejects off-curve points, the point at infinity, and out-of-range coordinates.
    fn validate_p256_point(&self, x: &[u8; 32], y: &[u8; 32]) -> Result<(), CryptoError>;
}

/// Native host implementation backed by `getrandom` and `p256` (excluded from WASM).
#[cfg(not(target_arch = "wasm32"))]
#[derive(Debug, Default, Clone, Copy)]
pub struct HostCrypto;

#[cfg(not(target_arch = "wasm32"))]
impl Crypto for HostCrypto {
    fn random_nonce(&self) -> Result<[u8; 32], CryptoError> {
        let mut nonce = [0u8; 32];
        getrandom::fill(&mut nonce).map_err(|err| CryptoError(format!("getrandom: {err}")))?;
        Ok(nonce)
    }

    fn validate_p256_point(&self, x: &[u8; 32], y: &[u8; 32]) -> Result<(), CryptoError> {
        let mut sec1 = [0u8; 65];
        sec1[0] = 0x04;
        sec1[1..33].copy_from_slice(x);
        sec1[33..65].copy_from_slice(y);
        p256::PublicKey::from_sec1_bytes(&sec1)
            .map(|_| ())
            .map_err(|err| CryptoError(format!("invalid P-256 point: {err}")))
    }
}
