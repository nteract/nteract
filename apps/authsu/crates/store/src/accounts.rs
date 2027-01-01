//! Store operations for passkey registration (`POST /api/register/begin` and
//! `POST /api/register/finish`).
//!
//! First-run bootstrap is promoted into a real `first_run` invitation row by
//! `POST /api/first-run`, so registration queries check only real `secrets` and
//! `invitations` rows.

use authsu_policy::registration::{ORG_KIND_STANDARD, ORG_ROLE_ADMIN};
use serde::Serialize;

use crate::{BatchExecError, BatchResult, OpMeta, SqlValue, Statement, Store, StoreError};

/// Error code when the advisory invitation lookup fails transiently.
pub const CODE_INVITATION_CHECK_FAILED: &str = "registration_invitation_check_failed";

/// Error code when the advisory invitation lookup hits a schema or row-shape defect.
pub const CODE_INVITATION_CHECK_REJECTED: &str = "registration_invitation_check_rejected";

/// Error code when account creation fails transiently or conflicts.
pub const CODE_REGISTRATION_ACCEPT_FAILED: &str = "registration_accept_failed";

/// Error code when account creation violates a CHECK/FK rule or returns an unexpected batch shape.
pub const CODE_REGISTRATION_ACCEPT_REJECTED: &str = "registration_accept_rejected";

/// Audit event type recorded when a new account registers.
pub const EVENT_ACCOUNT_REGISTER: &str = "account.register";

const DESC_REGISTRATION_UNAVAILABLE: &str = "registration is temporarily unavailable";
const KIND_INVITATION: &str = "invitation";
const ATTESTATION_FORMAT_NONE: &str = "none";

const INVITATION_CHECK_OP: OpMeta = OpMeta {
    failed_code: CODE_INVITATION_CHECK_FAILED,
    rejected_code: CODE_INVITATION_CHECK_REJECTED,
    unavailable_message: DESC_REGISTRATION_UNAVAILABLE,
};

const REGISTRATION_ACCEPT_OP: OpMeta = OpMeta {
    failed_code: CODE_REGISTRATION_ACCEPT_FAILED,
    rejected_code: CODE_REGISTRATION_ACCEPT_REJECTED,
    unavailable_message: DESC_REGISTRATION_UNAVAILABLE,
};

/// Advisory read for a redeemable invitation's `type`. `create_account` re-checks
/// every predicate inside the write batch.
const REDEEMABLE_INVITATION_QUERY: &str = "\
SELECT i.type AS type \
FROM secrets s \
JOIN invitations i ON i.id = s.id AND i.kind = s.kind \
WHERE s.hash = ?1 \
  AND s.kind = ?2 \
  AND (s.revoked_at IS NULL OR s.revoked_at > ?3) \
  AND s.expires_at > ?3 \
  AND i.uses < i.num_invites";

const INSERT_PERSONAL_ORG_SQL: &str = "\
INSERT INTO orgs (id, kind, name, created_by, created_at) \
SELECT ?1, ?2, ?3, ?4, ?5 \
FROM secrets s \
JOIN invitations i ON i.id = s.id AND i.kind = s.kind \
WHERE s.hash = ?6 \
  AND s.kind = ?7 \
  AND i.type = ?8 \
  AND (s.revoked_at IS NULL OR s.revoked_at > ?5) \
  AND s.expires_at > ?5 \
  AND i.uses < i.num_invites \
  AND NOT EXISTS (SELECT 1 FROM invitation_orgs o WHERE o.invitation_id = i.id)";

const INSERT_USER_SQL: &str = "\
INSERT INTO users (id, user_handle, role, name, email, picture, created_at, org_id) \
SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, \
       COALESCE((SELECT o.org_id FROM invitation_orgs o WHERE o.invitation_id = i.id), ?8) \
FROM secrets s \
JOIN invitations i ON i.id = s.id AND i.kind = s.kind \
WHERE s.hash = ?9 \
  AND s.kind = ?10 \
  AND i.type = ?11 \
  AND (s.revoked_at IS NULL OR s.revoked_at > ?7) \
  AND s.expires_at > ?7 \
  AND i.uses < i.num_invites";

const REDEEM_INVITATION_SQL: &str = "\
UPDATE invitations \
SET uses = uses + 1 \
WHERE id = (SELECT s.id FROM secrets s WHERE s.hash = ?1 AND s.kind = ?2) \
  AND uses < num_invites \
  AND EXISTS (SELECT 1 FROM users u WHERE u.id = ?3)";

const INSERT_ORG_ADMIN_SQL: &str = "\
INSERT INTO org_admins (org_id, user_id, created_at) \
SELECT u.org_id, u.id, ?1 \
FROM users u \
WHERE u.id = ?2 \
  AND (EXISTS (SELECT 1 FROM orgs g WHERE g.id = u.org_id AND g.created_by = u.id) \
       OR EXISTS (SELECT 1 FROM secrets s \
                  JOIN invitation_orgs o ON o.invitation_id = s.id \
                  WHERE s.hash = ?3 AND s.kind = ?4 AND o.org_id = u.org_id AND o.role = ?5))";

const INSERT_CREDENTIAL_SQL: &str = "\
INSERT INTO credentials (id, credential_id, user_id, public_key, flags, metadata, created_at) \
VALUES (?1, ?2, (SELECT id FROM users WHERE user_handle = ?3), ?4, ?5, ?6, ?7)";

const INSERT_REGISTER_AUDIT_SQL: &str = "\
INSERT INTO audit_events \
  (id, at, type, user_id, actor_user_id, actor_agent_id, credential_kind, secret_id, target_id, \
   ip, user_agent, ray_id, country, client, approval_id) \
SELECT ?1, ?2, ?3, ?4, NULL, NULL, ?5, \
       (SELECT id FROM secrets WHERE hash = ?6 AND kind = ?5), \
       ?4, ?7, ?8, ?9, ?10, ?11, NULL \
WHERE 1";

#[derive(Serialize)]
struct CredentialMetadata<'a> {
    fmt: &'static str,
    aaguid: &'a str,
    transports: &'a [String],
}

/// Sanitized caller observations attached to the registration audit event.
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct RegisterAuditClient {
    /// Client IP (`CF-Connecting-IP`), empty when unknown/dropped.
    pub ip: String,
    /// `User-Agent`, empty when unknown/dropped.
    pub user_agent: String,
    /// `Cf-Ray`, empty when unknown/dropped.
    pub ray_id: String,
    /// `CF-IPCountry`, empty when unknown/dropped.
    pub country: String,
    /// Serialized edge-fact JSON object, empty when none.
    pub detail: String,
}

/// Account and initial passkey values written atomically by [`Store::create_account`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NewAccount {
    /// Fresh canonical lowercase UUIDv7 for `users.id`.
    pub user_id: String,
    /// 32-byte WebAuthn user handle (the challenge nonce).
    pub user_handle: [u8; 32],
    /// Account role resolved from `invitation_type`.
    pub role: String,
    /// Fresh canonical lowercase UUIDv7 for a personal org when the invitation names none.
    pub org_id: String,
    /// Personal org name (`orgName` or `"<name>'s org"`).
    pub org_name: String,
    /// Validated account display name.
    pub name: String,
    /// Validated account email.
    pub email: String,
    /// Built-in default monogram picture descriptor.
    pub picture: String,
    /// SHA-256 hash of the presented invitation token.
    pub token_hash: [u8; 32],
    /// Invitation type observed by [`Store::redeemable_invitation_type`].
    pub invitation_type: String,
    /// Fresh canonical lowercase UUIDv7 for `credentials.id`.
    pub credential_row_id: String,
    /// Authenticator-issued credential ID bytes.
    pub credential_id: Vec<u8>,
    /// Canonical CBOR-encoded ES256 COSE_Key bytes.
    pub public_key: Vec<u8>,
    /// Masked authenticator flags (UP, UV, BE, BS).
    pub flags: u8,
    /// Canonical lowercase UUID string for the authenticator AAGUID.
    pub aaguid: String,
    /// Sorted, deduplicated transport hints.
    pub transports: Vec<String>,
    /// Creation time in Unix seconds (also checked against invitation expiry/revocation).
    pub created_at: i64,
    /// Fresh canonical lowercase UUIDv7 for `audit_events.id`.
    pub audit_id: String,
    /// Sanitized caller observations for `audit_events`.
    pub audit_client: RegisterAuditClient,
}

impl Store<'_> {
    /// Return the `type` of the invitation matching `token_hash` if redeemable
    /// at `now_unix`, or `None`.
    pub async fn redeemable_invitation_type(
        &self,
        token_hash: &[u8; 32],
        now_unix: i64,
    ) -> Result<Option<String>, StoreError> {
        let stmt = redeemable_invitation_type_statement(token_hash, now_unix);
        let outcome = self.exec.exec(&[stmt]).await;
        decode_redeemable_invitation_type(outcome)
    }

    /// Atomically create the personal org (when unbound), user, invitation redemption,
    /// org admin entry (when creator or org-admin invitation), passkey credential,
    /// and audit event.
    pub async fn create_account(&self, account: &NewAccount) -> Result<(), StoreError> {
        let stmts = create_account_statements(account)?;
        let outcome = self.exec.exec(&stmts).await;
        decode_create_account(outcome)
    }
}

/// Build the advisory invitation lookup statement.
#[must_use]
pub fn redeemable_invitation_type_statement(token_hash: &[u8; 32], now_unix: i64) -> Statement {
    Statement::new(
        REDEEMABLE_INVITATION_QUERY,
        vec![
            SqlValue::Blob(token_hash.to_vec()),
            SqlValue::Text(KIND_INVITATION.to_owned()),
            SqlValue::Integer(now_unix),
        ],
    )
}

/// Decode the outcome of [`redeemable_invitation_type_statement`].
pub fn decode_redeemable_invitation_type(
    outcome: Result<Vec<BatchResult>, BatchExecError>,
) -> Result<Option<String>, StoreError> {
    INVITATION_CHECK_OP.decode_optional_single_row(outcome, |row| row.text())
}

/// Build the 6-statement atomic batch for [`Store::create_account`].
pub fn create_account_statements(account: &NewAccount) -> Result<[Statement; 6], StoreError> {
    let metadata_json = serde_json::to_string(&CredentialMetadata {
        fmt: ATTESTATION_FORMAT_NONE,
        aaguid: &account.aaguid,
        transports: &account.transports,
    })
    .map_err(|err| REGISTRATION_ACCEPT_OP.defect(format!("encode credential metadata: {err}")))?;

    let token_hash = SqlValue::Blob(account.token_hash.to_vec());
    let kind_inv = SqlValue::Text(KIND_INVITATION.to_owned());
    let created = SqlValue::Integer(account.created_at);

    Ok([
        Statement::new(
            INSERT_PERSONAL_ORG_SQL,
            vec![
                SqlValue::Text(account.org_id.clone()),
                SqlValue::Text(ORG_KIND_STANDARD.to_owned()),
                SqlValue::Text(account.org_name.clone()),
                SqlValue::Text(account.user_id.clone()),
                created.clone(),
                token_hash.clone(),
                kind_inv.clone(),
                SqlValue::Text(account.invitation_type.clone()),
            ],
        ),
        Statement::new(
            INSERT_USER_SQL,
            vec![
                SqlValue::Text(account.user_id.clone()),
                SqlValue::Blob(account.user_handle.to_vec()),
                SqlValue::Text(account.role.clone()),
                SqlValue::Text(account.name.clone()),
                SqlValue::Text(account.email.clone()),
                SqlValue::Text(account.picture.clone()),
                created.clone(),
                SqlValue::Text(account.org_id.clone()),
                token_hash.clone(),
                kind_inv.clone(),
                SqlValue::Text(account.invitation_type.clone()),
            ],
        ),
        Statement::new(
            REDEEM_INVITATION_SQL,
            vec![
                token_hash.clone(),
                kind_inv.clone(),
                SqlValue::Text(account.user_id.clone()),
            ],
        ),
        Statement::new(
            INSERT_ORG_ADMIN_SQL,
            vec![
                created.clone(),
                SqlValue::Text(account.user_id.clone()),
                token_hash.clone(),
                kind_inv.clone(),
                SqlValue::Text(ORG_ROLE_ADMIN.to_owned()),
            ],
        ),
        Statement::new(
            INSERT_CREDENTIAL_SQL,
            vec![
                SqlValue::Text(account.credential_row_id.clone()),
                SqlValue::Blob(account.credential_id.clone()),
                SqlValue::Blob(account.user_handle.to_vec()),
                SqlValue::Blob(account.public_key.clone()),
                SqlValue::Integer(i64::from(account.flags)),
                SqlValue::Text(metadata_json),
                created.clone(),
            ],
        ),
        Statement::new(
            INSERT_REGISTER_AUDIT_SQL,
            vec![
                SqlValue::Text(account.audit_id.clone()),
                created,
                SqlValue::Text(EVENT_ACCOUNT_REGISTER.to_owned()),
                SqlValue::Text(account.user_id.clone()),
                kind_inv,
                token_hash,
                nullable_text(&account.audit_client.ip),
                nullable_text(&account.audit_client.user_agent),
                nullable_text(&account.audit_client.ray_id),
                nullable_text(&account.audit_client.country),
                nullable_text(&account.audit_client.detail),
            ],
        ),
    ])
}

/// Decode the batch outcome of [`create_account_statements`].
pub fn decode_create_account(
    outcome: Result<Vec<BatchResult>, BatchExecError>,
) -> Result<(), StoreError> {
    let results = outcome.map_err(|err| REGISTRATION_ACCEPT_OP.classify_write_error(err))?;
    if results.len() != 6 {
        return Err(REGISTRATION_ACCEPT_OP.defect(format!(
            "create_account batch returned {} results, expected 6",
            results.len()
        )));
    }
    Ok(())
}

fn nullable_text(value: &str) -> SqlValue {
    if value.is_empty() {
        SqlValue::Null
    } else {
        SqlValue::Text(value.to_owned())
    }
}
