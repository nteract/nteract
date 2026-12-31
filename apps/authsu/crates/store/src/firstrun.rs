//! Store operations for first-run bootstrap status.

use authsu_policy::firstrun::FirstRunState;

use crate::{BatchExecError, BatchResult, OpMeta, SqlValue, Statement, Store, StoreError};

/// Error code when the first-run status query fails transiently.
pub const CODE_FIRST_RUN_CHECK_FAILED: &str = "first_run_check_failed";

/// Error code when the first-run status query returns a malformed result or schema defect.
pub const CODE_FIRST_RUN_CHECK_REJECTED: &str = "first_run_check_rejected";

/// `invitations.type` value for the first-run bootstrap invitation.
pub const INVITATION_FIRST_RUN: &str = "first_run";

const FIRST_RUN_UNAVAILABLE_MSG: &str = "first-run status is temporarily unavailable";

/// One statement so all three facts describe a single atomic snapshot.
/// Each `EXISTS (SELECT 1 ...)` short-circuits at the first matching row.
const FIRST_RUN_STATE_QUERY: &str = "\
SELECT EXISTS (SELECT 1 FROM users) AS has_users, \
       EXISTS (SELECT 1 FROM invitations) AS has_invitations, \
       EXISTS (SELECT 1 FROM invitations WHERE type = ?) AS has_first_run_invitation";

const FIRST_RUN_OP: OpMeta = OpMeta {
    failed_code: CODE_FIRST_RUN_CHECK_FAILED,
    rejected_code: CODE_FIRST_RUN_CHECK_REJECTED,
    unavailable_message: FIRST_RUN_UNAVAILABLE_MSG,
};

impl Store<'_> {
    /// Read the atomic first-run bootstrap snapshot.
    pub async fn first_run_state(&self) -> Result<FirstRunState, StoreError> {
        let stmt = first_run_state_statement();
        let outcome = self.exec.exec(&[stmt]).await;
        decode_first_run_state(outcome)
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
