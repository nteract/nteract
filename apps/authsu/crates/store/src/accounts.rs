//! Store operations for passkey registration (`POST /api/pre-register`,
//! `POST /api/register/begin`, and `POST /api/register/finish`).
//!
//! First-run bootstrap is promoted into a real `first_run` invitation row by
//! `POST /api/first-run`, so registration queries check only real `secrets` and
//! `invitations` rows.

use authsu_policy::registration::{InvitationType, OrgRole, ORG_KIND_STANDARD, ORG_ROLE_ADMIN};
use serde::Serialize;

use crate::{
    BatchExecError, BatchResult, OpMeta, RowDecodeError, RowDecoder, SqlValue, Statement, Store,
    StoreError,
};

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

macro_rules! active_secret_predicate {
    ($now:literal) => {
        concat!(
            "(s.revoked_at IS NULL OR s.revoked_at > ",
            $now,
            ") AND s.expires_at > ",
            $now
        )
    };
}

macro_rules! redeemable_invitation_where {
    ($hash:literal, $kind:literal, $now:literal) => {
        concat!(
            "WHERE s.hash = ",
            $hash,
            " AND s.kind = ",
            $kind,
            " AND ",
            active_secret_predicate!($now),
            " AND i.uses < i.num_invites"
        )
    };
}

/// Advisory read for a redeemable invitation's `type`. `create_account` re-checks
/// every predicate inside the write batch.
const REDEEMABLE_INVITATION_QUERY: &str = concat!(
    "SELECT i.type AS type \
     FROM secrets s \
     JOIN invitations i ON i.id = s.id AND i.kind = s.kind ",
    redeemable_invitation_where!("?1", "?2", "?3"),
);

/// Advisory read for a redeemable invitation's `type` plus the live organization
/// name and role it names. Shares [`redeemable_invitation_where!`] with
/// [`REDEEMABLE_INVITATION_QUERY`].
const INVITATION_OFFER_QUERY: &str = concat!(
    "SELECT i.type AS type, g.name AS org_name, o.role AS org_role \
     FROM secrets s \
     JOIN invitations i ON i.id = s.id AND i.kind = s.kind \
     LEFT JOIN invitation_orgs o ON o.invitation_id = i.id \
     LEFT JOIN orgs g ON g.id = o.org_id AND g.kind = o.kind ",
    redeemable_invitation_where!("?1", "?2", "?3"),
);

const INSERT_PERSONAL_ORG_SQL: &str = concat!(
    "INSERT INTO orgs (id, kind, name, created_by, created_at) \
     SELECT ?1, ?2, ?3, ?4, ?5 \
     FROM secrets s \
     JOIN invitations i ON i.id = s.id AND i.kind = s.kind \
     WHERE s.hash = ?6 \
       AND s.kind = ?7 \
       AND i.type = ?8 \
       AND ",
    active_secret_predicate!("?5"),
    " AND i.uses < i.num_invites \
      AND NOT EXISTS (SELECT 1 FROM invitation_orgs o WHERE o.invitation_id = i.id) \
      RETURNING id",
);

const INSERT_USER_SQL: &str = concat!(
    "INSERT INTO users (id, user_handle, role, name, email, picture, created_at, org_id) \
     SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, \
            COALESCE((SELECT o.org_id FROM invitation_orgs o WHERE o.invitation_id = i.id), ?8) \
     FROM secrets s \
     JOIN invitations i ON i.id = s.id AND i.kind = s.kind \
     WHERE s.hash = ?9 \
       AND s.kind = ?10 \
       AND i.type = ?11 \
       AND ",
    active_secret_predicate!("?7"),
    " AND i.uses < i.num_invites",
);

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

/// Organization bound to a redeemable invitation.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct InvitedOrg {
    /// Live `orgs.name` of the bound organization.
    pub name: String,
    /// Validated `invitation_orgs.role`.
    pub role: OrgRole,
}

/// What a redeemable invitation offers the person who registers with it.
///
/// The type makes half-NULL `(org_name, org_role)` rows and unrecognized
/// `invitations.type` / `invitation_orgs.role` values unrepresentable.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct InvitationOffer {
    /// Validated `invitations.type`.
    pub invitation_type: InvitationType,
    /// Bound organization offer, or `None` when the invitation creates a personal org.
    pub org: Option<InvitedOrg>,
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
    pub invitation_type: InvitationType,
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
    /// Return the validated [`InvitationType`] of the invitation matching
    /// `token_hash` if redeemable at `now_unix`, or `None`.
    pub async fn redeemable_invitation_type(
        &self,
        token_hash: &[u8; 32],
        now_unix: i64,
    ) -> Result<Option<InvitationType>, StoreError> {
        let stmt = redeemable_invitation_type_statement(token_hash, now_unix);
        let outcome = self.exec.exec(&[stmt]).await;
        decode_redeemable_invitation_type(outcome)
    }

    /// Return what the invitation matching `token_hash` offers if redeemable at
    /// `now_unix`, or `None`. Advisory: [`Store::create_account`] re-checks in
    /// its write batch.
    pub async fn invitation_offer(
        &self,
        token_hash: &[u8; 32],
        now_unix: i64,
    ) -> Result<Option<InvitationOffer>, StoreError> {
        let stmt = invitation_offer_statement(token_hash, now_unix);
        let outcome = self.exec.exec(&[stmt]).await;
        decode_invitation_offer(outcome)
    }

    /// Atomically create the personal org (when unbound), user, invitation redemption,
    /// org admin entry (when creator or org-admin invitation), passkey credential,
    /// and audit event.
    pub async fn create_account(&self, account: &NewAccount) -> Result<CreatedAccount, StoreError> {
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

fn parse_invitation_type(raw_type: &str) -> Result<InvitationType, RowDecodeError> {
    InvitationType::parse(raw_type).ok_or_else(|| RowDecodeError::TypeMismatch {
        index: 0,
        expected: "known invitation type",
        actual: format!("text({raw_type:?})"),
    })
}

/// Decode the outcome of [`redeemable_invitation_type_statement`].
///
/// Rejects unrecognized `invitations.type` values as internal defects.
pub fn decode_redeemable_invitation_type(
    outcome: Result<Vec<BatchResult>, BatchExecError>,
) -> Result<Option<InvitationType>, StoreError> {
    INVITATION_CHECK_OP.decode_optional_single_row(outcome, |row| {
        let raw_type = row.text()?;
        parse_invitation_type(&raw_type)
    })
}

/// Build the advisory invitation-offer lookup statement for `POST /api/pre-register`.
#[must_use]
pub fn invitation_offer_statement(token_hash: &[u8; 32], now_unix: i64) -> Statement {
    Statement::new(
        INVITATION_OFFER_QUERY,
        vec![
            SqlValue::Blob(token_hash.to_vec()),
            SqlValue::Text(KIND_INVITATION.to_owned()),
            SqlValue::Integer(now_unix),
        ],
    )
}

/// Decode the outcome of [`invitation_offer_statement`].
///
/// Rejects half-NULL `(org_name, org_role)` rows and unrecognized
/// `invitations.type` or `invitation_orgs.role` values as internal defects.
pub fn decode_invitation_offer(
    outcome: Result<Vec<BatchResult>, BatchExecError>,
) -> Result<Option<InvitationOffer>, StoreError> {
    INVITATION_CHECK_OP.decode_optional_single_row(outcome, |row| {
        let raw_type = row.text()?;
        let org_name = row.opt_text()?;
        let org_role = row.opt_text()?;

        let invitation_type = parse_invitation_type(&raw_type)?;

        let org = match (org_name, org_role) {
            (None, None) => None,
            (Some(name), Some(raw_role)) => {
                let role =
                    OrgRole::parse(&raw_role).ok_or_else(|| RowDecodeError::TypeMismatch {
                        index: 2,
                        expected: "known org role",
                        actual: format!("text({raw_role:?})"),
                    })?;
                Some(InvitedOrg { name, role })
            }
            (Some(_), None) => {
                return Err(RowDecodeError::TypeMismatch {
                    index: 2,
                    expected: "text matching non-null org_name",
                    actual: "null".to_owned(),
                });
            }
            (None, Some(_)) => {
                return Err(RowDecodeError::TypeMismatch {
                    index: 1,
                    expected: "text matching non-null org_role",
                    actual: "null".to_owned(),
                });
            }
        };

        Ok(InvitationOffer {
            invitation_type,
            org,
        })
    })
}

/// Outcome of [`Store::create_account`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CreatedAccount {
    /// ID of the newly inserted personal organization, or `None` when the
    /// invitation bound an existing organization.
    pub personal_org_id: Option<String>,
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
                SqlValue::Text(account.invitation_type.as_str().to_owned()),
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
                SqlValue::Text(account.invitation_type.as_str().to_owned()),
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
///
/// Determines whether a personal organization was inserted from `RETURNING id`
/// rows rather than `meta.changes`, because SQLite (`sqlite3_changes()`) and
/// Cloudflare D1 (`meta.changes`) disagree on whether trigger writes count.
pub fn decode_create_account(
    outcome: Result<Vec<BatchResult>, BatchExecError>,
) -> Result<CreatedAccount, StoreError> {
    let results = outcome.map_err(|err| REGISTRATION_ACCEPT_OP.classify_write_error(err))?;
    let [org_insert, _, _, _, _, _] = results.as_slice() else {
        return Err(REGISTRATION_ACCEPT_OP.defect(format!(
            "create_account batch returned {} results, expected 6",
            results.len()
        )));
    };
    let personal_org_id = match org_insert.rows.as_slice() {
        [] => None,
        [row] => {
            let mut decoder = RowDecoder::new(row);
            let id = decoder
                .text()
                .map_err(|e| REGISTRATION_ACCEPT_OP.defect(e.to_string()))?;
            decoder
                .finish()
                .map_err(|e| REGISTRATION_ACCEPT_OP.defect(e.to_string()))?;
            Some(id)
        }
        rows => {
            return Err(REGISTRATION_ACCEPT_OP.defect(format!(
                "create_account personal org insert returned {} rows, expected 0 or 1",
                rows.len()
            )));
        }
    };
    Ok(CreatedAccount { personal_org_id })
}

fn nullable_text(value: &str) -> SqlValue {
    if value.is_empty() {
        SqlValue::Null
    } else {
        SqlValue::Text(value.to_owned())
    }
}

#[cfg(test)]
mod tests {
    use authsu_policy::registration::{InvitationType, OrgRole};

    use super::{
        decode_invitation_offer, decode_redeemable_invitation_type, invitation_offer_statement,
        redeemable_invitation_type_statement, InvitationOffer, InvitedOrg,
        CODE_INVITATION_CHECK_FAILED, CODE_INVITATION_CHECK_REJECTED, INVITATION_OFFER_QUERY,
        KIND_INVITATION, REDEEMABLE_INVITATION_QUERY,
    };
    use crate::{BatchExecError, BatchResult, SqlValue, StoreError};

    fn rows_outcome(rows: Vec<Vec<SqlValue>>) -> Result<Vec<BatchResult>, BatchExecError> {
        Ok(vec![BatchResult { changes: 0, rows }])
    }

    #[test]
    fn invitation_offer_statement_shares_redeem_predicates() {
        let hash = [0x11u8; 32];
        let now = 1_767_225_600;
        let offer_stmt = invitation_offer_statement(&hash, now);
        let redeem_stmt = redeemable_invitation_type_statement(&hash, now);

        assert_eq!(offer_stmt.args, redeem_stmt.args);
        assert_eq!(
            offer_stmt.args,
            vec![
                SqlValue::Blob(hash.to_vec()),
                SqlValue::Text(KIND_INVITATION.to_owned()),
                SqlValue::Integer(now),
            ]
        );

        let offer_where = INVITATION_OFFER_QUERY
            .split_once("WHERE ")
            .map(|(_, rest)| rest);
        let redeem_where = REDEEMABLE_INVITATION_QUERY
            .split_once("WHERE ")
            .map(|(_, rest)| rest);
        assert!(offer_where.is_some());
        assert_eq!(offer_where, redeem_where);

        for fragment in [
            "SELECT i.type AS type, g.name AS org_name, o.role AS org_role",
            "FROM secrets s",
            "JOIN invitations i ON i.id = s.id AND i.kind = s.kind",
            "LEFT JOIN invitation_orgs o ON o.invitation_id = i.id",
            "LEFT JOIN orgs g ON g.id = o.org_id AND g.kind = o.kind",
        ] {
            assert!(
                INVITATION_OFFER_QUERY.contains(fragment),
                "missing SQL fragment: {fragment}"
            );
        }
    }

    #[test]
    fn decodes_valid_invitation_offers_and_none() {
        let cases = [
            (
                "org member",
                vec![vec![
                    SqlValue::Text("member".to_owned()),
                    SqlValue::Text("Acme".to_owned()),
                    SqlValue::Text("member".to_owned()),
                ]],
                Some(InvitationOffer {
                    invitation_type: InvitationType::Member,
                    org: Some(InvitedOrg {
                        name: "Acme".to_owned(),
                        role: OrgRole::Member,
                    }),
                }),
            ),
            (
                "org admin",
                vec![vec![
                    SqlValue::Text("member".to_owned()),
                    SqlValue::Text("Acme".to_owned()),
                    SqlValue::Text("admin".to_owned()),
                ]],
                Some(InvitationOffer {
                    invitation_type: InvitationType::Member,
                    org: Some(InvitedOrg {
                        name: "Acme".to_owned(),
                        role: OrgRole::Admin,
                    }),
                }),
            ),
            (
                "personal admin",
                vec![vec![
                    SqlValue::Text("admin".to_owned()),
                    SqlValue::Null,
                    SqlValue::Null,
                ]],
                Some(InvitationOffer {
                    invitation_type: InvitationType::Admin,
                    org: None,
                }),
            ),
            (
                "first run",
                vec![vec![
                    SqlValue::Text("first_run".to_owned()),
                    SqlValue::Null,
                    SqlValue::Null,
                ]],
                Some(InvitationOffer {
                    invitation_type: InvitationType::FirstRun,
                    org: None,
                }),
            ),
            ("unredeemable or unknown", vec![], None),
        ];

        for (name, rows, want) in cases {
            assert_eq!(
                decode_invitation_offer(rows_outcome(rows)),
                Ok(want),
                "case {name:?}"
            );
        }
    }

    #[test]
    fn rejects_defective_invitation_offer_rows() {
        let cases = [
            (
                "two rows",
                vec![
                    vec![
                        SqlValue::Text("member".to_owned()),
                        SqlValue::Null,
                        SqlValue::Null,
                    ],
                    vec![
                        SqlValue::Text("admin".to_owned()),
                        SqlValue::Null,
                        SqlValue::Null,
                    ],
                ],
            ),
            (
                "type is null",
                vec![vec![SqlValue::Null, SqlValue::Null, SqlValue::Null]],
            ),
            (
                "type is blob",
                vec![vec![
                    SqlValue::Blob(b"member".to_vec()),
                    SqlValue::Null,
                    SqlValue::Null,
                ]],
            ),
            (
                "unknown invitation type",
                vec![vec![
                    SqlValue::Text("e2e_no_role".to_owned()),
                    SqlValue::Null,
                    SqlValue::Null,
                ]],
            ),
            (
                "org name is integer",
                vec![vec![
                    SqlValue::Text("member".to_owned()),
                    SqlValue::Integer(1),
                    SqlValue::Text("member".to_owned()),
                ]],
            ),
            (
                "org name is blob",
                vec![vec![
                    SqlValue::Text("member".to_owned()),
                    SqlValue::Blob(b"Acme".to_vec()),
                    SqlValue::Text("admin".to_owned()),
                ]],
            ),
            (
                "role is blob",
                vec![vec![
                    SqlValue::Text("member".to_owned()),
                    SqlValue::Text("Acme".to_owned()),
                    SqlValue::Blob(b"member".to_vec()),
                ]],
            ),
            (
                "unknown org role",
                vec![vec![
                    SqlValue::Text("member".to_owned()),
                    SqlValue::Text("Acme".to_owned()),
                    SqlValue::Text("owner".to_owned()),
                ]],
            ),
            (
                "half-null org name present role null",
                vec![vec![
                    SqlValue::Text("member".to_owned()),
                    SqlValue::Text("Acme".to_owned()),
                    SqlValue::Null,
                ]],
            ),
            (
                "half-null org name null role present",
                vec![vec![
                    SqlValue::Text("member".to_owned()),
                    SqlValue::Null,
                    SqlValue::Text("member".to_owned()),
                ]],
            ),
            (
                "too few columns",
                vec![vec![
                    SqlValue::Text("member".to_owned()),
                    SqlValue::Text("Acme".to_owned()),
                ]],
            ),
            (
                "too many columns",
                vec![vec![
                    SqlValue::Text("member".to_owned()),
                    SqlValue::Text("Acme".to_owned()),
                    SqlValue::Text("member".to_owned()),
                    SqlValue::Text("extra".to_owned()),
                ]],
            ),
            ("empty row", vec![vec![]]),
        ];

        for (name, rows) in cases {
            let err = decode_invitation_offer(rows_outcome(rows));
            assert!(
                matches!(
                    err,
                    Err(StoreError::Defect {
                        code: CODE_INVITATION_CHECK_REJECTED,
                        ..
                    })
                ),
                "case {name:?} got {err:?}"
            );
        }

        // Wrong batch result count is also a defect.
        assert!(matches!(
            decode_invitation_offer(Ok(vec![])),
            Err(StoreError::Defect {
                code: CODE_INVITATION_CHECK_REJECTED,
                ..
            })
        ));
    }

    #[test]
    fn decodes_redeemable_invitation_type_and_rejects_unknown_values() {
        assert_eq!(
            decode_redeemable_invitation_type(rows_outcome(vec![vec![SqlValue::Text(
                "first_run".to_owned()
            )]])),
            Ok(Some(InvitationType::FirstRun))
        );
        assert_eq!(
            decode_redeemable_invitation_type(rows_outcome(vec![vec![SqlValue::Text(
                "member".to_owned()
            )]])),
            Ok(Some(InvitationType::Member))
        );
        assert_eq!(
            decode_redeemable_invitation_type(rows_outcome(vec![vec![SqlValue::Text(
                "admin".to_owned()
            )]])),
            Ok(Some(InvitationType::Admin))
        );
        assert_eq!(
            decode_redeemable_invitation_type(rows_outcome(vec![])),
            Ok(None)
        );
        assert!(matches!(
            decode_redeemable_invitation_type(rows_outcome(vec![vec![SqlValue::Text(
                "e2e_no_role".to_owned()
            )]])),
            Err(StoreError::Defect {
                code: CODE_INVITATION_CHECK_REJECTED,
                ..
            })
        ));
    }

    #[test]
    fn classifies_invitation_offer_exec_errors() {
        assert!(matches!(
            decode_invitation_offer(Err(BatchExecError::Database(
                "D1_ERROR: overloaded".to_owned()
            ))),
            Err(StoreError::Unavailable {
                code: CODE_INVITATION_CHECK_FAILED,
                message: "registration is temporarily unavailable",
                ..
            })
        ));
        assert!(matches!(
            decode_invitation_offer(Err(BatchExecError::Protocol("bad frame".to_owned()))),
            Err(StoreError::Unavailable {
                code: CODE_INVITATION_CHECK_FAILED,
                message: "registration is temporarily unavailable",
                ..
            })
        ));
        assert!(matches!(
            decode_invitation_offer(Err(BatchExecError::Database(
                "SQLITE_CONSTRAINT_CHECK: bad".to_owned()
            ))),
            Err(StoreError::Defect {
                code: CODE_INVITATION_CHECK_REJECTED,
                ..
            })
        ));
    }

    #[test]
    fn decode_create_account_reads_returning_id_and_rejects_defects() {
        use super::{decode_create_account, CreatedAccount, CODE_REGISTRATION_ACCEPT_REJECTED};

        let batch_with_org_rows = |rows: Vec<Vec<SqlValue>>| {
            Ok(vec![
                BatchResult { changes: 0, rows },
                BatchResult {
                    changes: 1,
                    rows: vec![],
                },
                BatchResult {
                    changes: 1,
                    rows: vec![],
                },
                BatchResult {
                    changes: 0,
                    rows: vec![],
                },
                BatchResult {
                    changes: 1,
                    rows: vec![],
                },
                BatchResult {
                    changes: 1,
                    rows: vec![],
                },
            ])
        };

        assert_eq!(
            decode_create_account(batch_with_org_rows(vec![])),
            Ok(CreatedAccount {
                personal_org_id: None,
            })
        );
        assert_eq!(
            decode_create_account(batch_with_org_rows(vec![vec![SqlValue::Text(
                "org-1".to_owned()
            )]])),
            Ok(CreatedAccount {
                personal_org_id: Some("org-1".to_owned()),
            })
        );
        assert!(matches!(
            decode_create_account(batch_with_org_rows(vec![
                vec![SqlValue::Text("org-1".to_owned())],
                vec![SqlValue::Text("org-2".to_owned())],
            ])),
            Err(StoreError::Defect {
                code: CODE_REGISTRATION_ACCEPT_REJECTED,
                ..
            })
        ));
        assert!(matches!(
            decode_create_account(batch_with_org_rows(vec![vec![SqlValue::Integer(1)]])),
            Err(StoreError::Defect {
                code: CODE_REGISTRATION_ACCEPT_REJECTED,
                ..
            })
        ));
        assert!(matches!(
            decode_create_account(Ok(vec![])),
            Err(StoreError::Defect {
                code: CODE_REGISTRATION_ACCEPT_REJECTED,
                ..
            })
        ));
    }
}
