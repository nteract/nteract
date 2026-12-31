//! Store operations for first-run bootstrap (`POST /api/first-run`).

use authsu_policy::firstrun::FirstRunState;

use crate::{BatchExecError, BatchResult, OpMeta, SqlValue, Statement, Store, StoreError};

/// Error code when the first-run query or promotion fails transiently.
pub const CODE_FIRST_RUN_CHECK_FAILED: &str = "first_run_check_failed";

/// Error code when the first-run query or promotion returns a malformed result or schema defect.
pub const CODE_FIRST_RUN_CHECK_REJECTED: &str = "first_run_check_rejected";

/// `invitations.type` value for the first-run bootstrap invitation.
pub const INVITATION_FIRST_RUN: &str = "first_run";

/// Default lifetime of a promoted first-run invitation (10 years in seconds).
pub const FIRST_RUN_INVITATION_TTL_SECS: i64 = 10 * 365 * 24 * 60 * 60;

const FIRST_RUN_UNAVAILABLE_MSG: &str = "first-run status is temporarily unavailable";

/// One statement so all three facts describe a single atomic snapshot.
/// Each `EXISTS (SELECT 1 ...)` short-circuits at the first matching row.
const FIRST_RUN_STATE_QUERY: &str = "\
SELECT EXISTS (SELECT 1 FROM users) AS has_users, \
       EXISTS (SELECT 1 FROM invitations) AS has_invitations, \
       EXISTS (SELECT 1 FROM invitations WHERE type = ?) AS has_first_run_invitation";

const PROMOTE_SECRET_SQL: &str = "\
INSERT INTO secrets (id, kind, hash, expires_at, created_at) \
SELECT ?1, 'invitation', ?2, ?3, ?4 \
WHERE NOT EXISTS (SELECT 1 FROM users) \
  AND NOT EXISTS (SELECT 1 FROM invitations)";

const PROMOTE_INVITATION_SQL: &str = "\
INSERT INTO invitations (id, kind, type, label, num_invites, uses) \
SELECT ?1, 'invitation', ?2, '', 1, 0 \
WHERE EXISTS (SELECT 1 FROM secrets WHERE id = ?1 AND kind = 'invitation') \
  AND NOT EXISTS (SELECT 1 FROM users) \
  AND NOT EXISTS (SELECT 1 FROM invitations)";

const FIRST_RUN_OP: OpMeta = OpMeta {
    failed_code: CODE_FIRST_RUN_CHECK_FAILED,
    rejected_code: CODE_FIRST_RUN_CHECK_REJECTED,
    unavailable_message: FIRST_RUN_UNAVAILABLE_MSG,
};

/// Outcome of attempting to atomically promote `FIRST_RUN_SECRET` into a
/// single-use admin invitation.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PromoteFirstRunOutcome {
    /// Both `secrets` and `invitations` rows were inserted.
    Created,
    /// A user or invitation already existed, so nothing was inserted.
    Skipped,
}

impl Store<'_> {
    /// Read the atomic first-run bootstrap snapshot.
    pub async fn first_run_state(&self) -> Result<FirstRunState, StoreError> {
        let stmt = first_run_state_statement();
        let outcome = self.exec.exec(&[stmt]).await;
        decode_first_run_state(outcome)
    }

    /// Atomically promote `token_hash` into a single-use `first_run` invitation
    /// iff no users and no invitations exist.
    pub async fn promote_first_run_invitation(
        &self,
        token_hash: &[u8; 32],
        created_at: i64,
        expires_at: i64,
    ) -> Result<PromoteFirstRunOutcome, StoreError> {
        let stmts = promote_first_run_statements(token_hash, created_at, expires_at);
        let outcome = self.exec.exec(&stmts).await;
        decode_promote_first_run(outcome)
    }
}

/// Build the single-statement batch for reading [`FirstRunState`].
#[must_use]
pub fn first_run_state_statement() -> Statement {
    Statement::new(
        FIRST_RUN_STATE_QUERY,
        vec![SqlValue::Text(INVITATION_FIRST_RUN.to_owned())],
    )
}

/// Build the two-statement atomic batch that promotes `token_hash` into a
/// single-use `first_run` invitation iff no users and no invitations exist.
#[must_use]
pub fn promote_first_run_statements(
    token_hash: &[u8; 32],
    created_at: i64,
    expires_at: i64,
) -> [Statement; 2] {
    let id = uuid_from_hash(token_hash);
    [
        Statement::new(
            PROMOTE_SECRET_SQL,
            vec![
                SqlValue::Text(id.clone()),
                SqlValue::Blob(token_hash.to_vec()),
                SqlValue::Integer(expires_at),
                SqlValue::Integer(created_at),
            ],
        ),
        Statement::new(
            PROMOTE_INVITATION_SQL,
            vec![
                SqlValue::Text(id),
                SqlValue::Text(INVITATION_FIRST_RUN.to_owned()),
            ],
        ),
    ]
}

/// Decode the batch outcome of [`first_run_state_statement`].
///
/// The `SELECT EXISTS(...)` query always returns exactly 1 result with 1 row
/// and 3 boolean columns. Zero rows, extra rows, extra/missing columns, or
/// non-boolean values are classified as internal defects.
pub fn decode_first_run_state(
    outcome: Result<Vec<BatchResult>, BatchExecError>,
) -> Result<FirstRunState, StoreError> {
    FIRST_RUN_OP.decode_single_row(outcome, |row| {
        Ok(FirstRunState {
            has_users: row.boolean()?,
            has_invitations: row.boolean()?,
            has_first_run_invitation: row.boolean()?,
        })
    })
}

/// Decode the batch outcome of [`promote_first_run_statements`].
///
/// Both statements must report either `(1, 1)` (created) or `(0, 0)` (skipped).
/// Any partial change count or wrong batch length is treated as an internal defect.
pub fn decode_promote_first_run(
    outcome: Result<Vec<BatchResult>, BatchExecError>,
) -> Result<PromoteFirstRunOutcome, StoreError> {
    let results = outcome.map_err(|err| FIRST_RUN_OP.classify_read_error(err))?;
    let [secret_res, inv_res] = results.as_slice() else {
        return Err(FIRST_RUN_OP.defect(format!(
            "promote batch returned {} results, expected 2",
            results.len()
        )));
    };
    match (secret_res.changes, inv_res.changes) {
        (1, 1) => Ok(PromoteFirstRunOutcome::Created),
        (0, 0) => Ok(PromoteFirstRunOutcome::Skipped),
        (s, i) => Err(FIRST_RUN_OP.defect(format!(
            "promote batch reported inconsistent changes: secrets={s}, invitations={i}"
        ))),
    }
}

/// Format the first 16 bytes of a 32-byte digest as a canonical lowercase UUID
/// (`8-4-4-4-12` hex) satisfying `migrations/0001_schema.sql`'s UUID `CHECK`.
fn uuid_from_hash(hash: &[u8; 32]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(36);
    for (idx, byte) in hash.iter().take(16).enumerate() {
        if matches!(idx, 4 | 6 | 8 | 10) {
            out.push('-');
        }
        out.push(HEX[usize::from(byte >> 4)] as char);
        out.push(HEX[usize::from(byte & 0x0f)] as char);
    }
    out
}
