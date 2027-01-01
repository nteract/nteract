//! WebAuthn passkey registration verification matching `internal/webauthn/`.
//!
//! Enforces attestation `"none"`, ES256 over P-256, user presence & user
//! verification, no extensions, CTAP2 canonical CBOR, and exact origin/RP ID.

mod cbor;
mod clientdata;
mod cose;
mod register;

pub use clientdata::MAX_CLIENT_DATA_JSON;
pub use register::{verify, MAX_ATTESTATION_OBJECT, MAX_TRANSPORTS};

use thiserror::Error;

/// Sentinel WebAuthn verification errors (details are for logs only).
#[derive(Debug, Clone, PartialEq, Eq, Error)]
pub enum WebAuthnError {
    /// `clientDataJSON` was malformed or did not describe a registration for this RP.
    #[error("invalid client data: {0}")]
    ClientData(String),
    /// `attestationObject` was malformed, non-canonical CBOR, or not format `"none"`.
    #[error("invalid attestation object: {0}")]
    Attestation(String),
    /// Authenticator data was malformed or failed RP hash, flags, or credential ID checks.
    #[error("invalid authenticator data: {0}")]
    AuthData(String),
    /// Credential public key was malformed, not ES256 P-256, non-canonical, or off-curve.
    #[error("invalid credential public key: {0}")]
    PublicKey(String),
    /// Reported transports were invalid.
    #[error("invalid transports: {0}")]
    Transports(String),
}

/// Authenticator data flag bits (WebAuthn section 6.1).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Flags(pub u8);

impl Flags {
    /// UP: user was present.
    pub const USER_PRESENT: u8 = 1 << 0;
    /// UV: user was verified (biometric or PIN).
    pub const USER_VERIFIED: u8 = 1 << 2;
    /// BE: credential can be backed up (synced).
    pub const BACKUP_ELIGIBLE: u8 = 1 << 3;
    /// BS: credential is currently backed up.
    pub const BACKUP_STATE: u8 = 1 << 4;
    /// AT: attested credential data follows.
    pub(crate) const ATTESTED_CREDENTIAL_DATA: u8 = 1 << 6;
    /// ED: extension data follows.
    pub(crate) const EXTENSION_DATA: u8 = 1 << 7;
    /// Reserved bits RFU1 (bit 1) and RFU2 (bit 5), which must be zero.
    pub(crate) const RESERVED_MASK: u8 = (1 << 1) | (1 << 5);
    /// Persisted bits: UP, UV, BE, and BS.
    const STORED_MASK: u8 =
        Self::USER_PRESENT | Self::USER_VERIFIED | Self::BACKUP_ELIGIBLE | Self::BACKUP_STATE;

    /// Return the flag bits stored in `credentials.flags` (UP, UV, BE, BS).
    #[must_use]
    pub const fn stored(self) -> u8 {
        self.0 & Self::STORED_MASK
    }
}

/// Verified passkey credential ready for persistence.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Credential {
    /// Authenticator-issued credential ID bytes.
    pub id: Vec<u8>,
    /// Canonical CBOR-encoded ES256 COSE_Key bytes.
    pub public_key: Vec<u8>,
    /// Authenticator data flags.
    pub flags: Flags,
    /// Authenticator AAGUID (all zero when hidden).
    pub aaguid: [u8; 16],
    /// Sorted, deduplicated transport hints.
    pub transports: Vec<String>,
}

/// Browser registration response fields (base64url without padding).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Registration<'a> {
    /// Credential `id` (must match `raw_id` and attested credential ID).
    pub id: &'a str,
    /// Credential `rawId`.
    pub raw_id: &'a str,
    /// `response.clientDataJSON`.
    pub client_data_json: &'a str,
    /// `response.attestationObject`.
    pub attestation_object: &'a str,
    /// `response.transports`.
    pub transports: &'a [String],
}

/// Verified registration result; caller must still validate `challenge`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Verified {
    /// Decoded challenge bytes echoed in `clientDataJSON`.
    pub challenge: Vec<u8>,
    /// Verified credential to persist.
    pub credential: Credential,
}
