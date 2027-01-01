//! Outbox queries and conditional acknowledgement for `profile_pending`.
//!
//! Matches `internal/store/profile_changes.go` in the Go oracle. Pending reads
//! return the raw `(marker, subject_kind, subject_id)` columns so the generic
//! outbox dispatcher can classify a single corrupted row as an invalid marker
//! without failing the entire batch page.

use crate::{BatchExecError, BatchResult, OpMeta, SqlValue, Statement, Store, StoreError};

/// Error code when reading pending profile markers fails transiently.
pub const CODE_PROFILE_PENDING_FAILED: &str = "profile_pending_failed";

/// Error code when reading pending profile markers hits a schema or row-shape defect.
pub const CODE_PROFILE_PENDING_REJECTED: &str = "profile_pending_rejected";

/// Error code when acknowledging a profile marker fails transiently.
pub const CODE_PROFILE_ACK_FAILED: &str = "profile_ack_failed";

/// Error code when acknowledging a profile marker hits a schema or batch-shape defect.
pub const CODE_PROFILE_ACK_REJECTED: &str = "profile_ack_rejected";

const DESC_PROFILE_SYNC_UNAVAILABLE: &str = "profile synchronization is temporarily unavailable";

/// Subject kind literal for a user account in `profile_pending`.
pub const SUBJECT_USER: &str = "user";

/// Subject kind literal for an agent in `profile_pending`.
pub const SUBJECT_AGENT: &str = "agent";

/// Subject kind literal for an organization or sandbox in `profile_pending`.
pub const SUBJECT_ORG: &str = "org";

const PROFILE_PENDING_OP: OpMeta = OpMeta {
    failed_code: CODE_PROFILE_PENDING_FAILED,
    rejected_code: CODE_PROFILE_PENDING_REJECTED,
    unavailable_message: DESC_PROFILE_SYNC_UNAVAILABLE,
};

const PROFILE_ACK_OP: OpMeta = OpMeta {
    failed_code: CODE_PROFILE_ACK_FAILED,
    rejected_code: CODE_PROFILE_ACK_REJECTED,
    unavailable_message: DESC_PROFILE_SYNC_UNAVAILABLE,
};

const PROFILE_PENDING_QUERY: &str = "\
SELECT marker, subject_kind, subject_id \
FROM profile_pending \
WHERE subject_kind = ?1 AND subject_id = ?2";

const PENDING_PROFILES_ALL_QUERY: &str = "\
SELECT marker, subject_kind, subject_id \
FROM profile_pending \
ORDER BY marker \
LIMIT ?1";

const PENDING_PROFILES_AFTER_QUERY: &str = "\
SELECT marker, subject_kind, subject_id \
FROM profile_pending \
WHERE marker > ?1 \
ORDER BY marker \
LIMIT ?2";

const ACK_PROFILE_QUERY: &str = "\
DELETE FROM profile_pending \
WHERE subject_kind = ?1 AND subject_id = ?2 AND marker = ?3";

/// Validated subject kind stored in `profile_pending.subject_kind`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum SubjectKind {
    /// A user account (`"user"`).
    User,
    /// An agent (`"agent"`).
    Agent,
    /// An organization or sandbox (`"org"`).
    Org,
}

impl SubjectKind {
    /// Canonical wire and SQL literal.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::User => SUBJECT_USER,
            Self::Agent => SUBJECT_AGENT,
            Self::Org => SUBJECT_ORG,
        }
    }

    /// Parse a canonical SQL/wire literal.
    #[must_use]
    pub fn parse(raw: &str) -> Option<Self> {
        match raw {
            SUBJECT_USER => Some(Self::User),
            SUBJECT_AGENT => Some(Self::Agent),
            SUBJECT_ORG => Some(Self::Org),
            _ => None,
        }
    }
}

/// One pending notification row from `profile_pending`.
///
/// `marker` is an AUTOINCREMENT sequence number assigned at each change and
/// never reused, so deleting by `(kind, id, marker)` cannot clear a newer
/// change for the same subject.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PendingProfile {
    /// Monotonic outbox marker sequence number.
    pub marker: i64,
    /// Raw `subject_kind` column value (validated by the dispatcher encoder).
    pub kind: String,
    /// Raw `subject_id` column value (validated by the dispatcher encoder).
    pub id: String,
}

impl Store<'_> {
    /// Return the pending marker for one subject, or `None` when none is pending.
    pub async fn profile_pending(
        &self,
        kind: &str,
        id: &str,
    ) -> Result<Option<PendingProfile>, StoreError> {
        let stmt = profile_pending_statement(kind, id);
        let outcome = self.exec.exec(&[stmt]).await;
        decode_profile_pending(outcome)
    }

    /// Return up to `limit` pending markers ordered oldest first, starting
    /// strictly after `after_marker` when provided (or from the beginning when `None`).
    pub async fn pending_profiles(
        &self,
        after_marker: Option<i64>,
        limit: usize,
    ) -> Result<Vec<PendingProfile>, StoreError> {
        let stmt = pending_profiles_statement(after_marker, limit);
        let outcome = self.exec.exec(&[stmt]).await;
        decode_pending_profiles(outcome)
    }

    /// Conditionally delete the exact marker `(kind, id, marker)`.
    ///
    /// Returns `Ok(true)` if the row was deleted, or `Ok(false)` if it was
    /// already cleared or replaced by a newer change.
    pub async fn ack_profile(&self, kind: &str, id: &str, marker: i64) -> Result<bool, StoreError> {
        let stmt = ack_profile_statement(kind, id, marker);
        let outcome = self.exec.exec(&[stmt]).await;
        decode_ack_profile(outcome)
    }
}

/// Build the single-subject pending lookup statement.
#[must_use]
pub fn profile_pending_statement(kind: &str, id: &str) -> Statement {
    Statement::new(
        PROFILE_PENDING_QUERY,
        vec![
            SqlValue::Text(kind.to_owned()),
            SqlValue::Text(id.to_owned()),
        ],
    )
}

/// Build the bounded oldest-first pending scan statement.
///
/// When `after_marker` is `None`, reads from the beginning of `profile_pending`
/// (including any corrupted row with `marker <= 0`) so `drain` sees the exact
/// same rows as single-subject [`profile_pending_statement`] lookups.
#[must_use]
pub fn pending_profiles_statement(after_marker: Option<i64>, limit: usize) -> Statement {
    let clamped_limit = i64::try_from(limit).unwrap_or(i64::MAX);
    match after_marker {
        None => Statement::new(
            PENDING_PROFILES_ALL_QUERY,
            vec![SqlValue::Integer(clamped_limit)],
        ),
        Some(after) => Statement::new(
            PENDING_PROFILES_AFTER_QUERY,
            vec![SqlValue::Integer(after), SqlValue::Integer(clamped_limit)],
        ),
    }
}

/// Build the conditional delete statement for acknowledging one marker.
#[must_use]
pub fn ack_profile_statement(kind: &str, id: &str, marker: i64) -> Statement {
    Statement::new(
        ACK_PROFILE_QUERY,
        vec![
            SqlValue::Text(kind.to_owned()),
            SqlValue::Text(id.to_owned()),
            SqlValue::Integer(marker),
        ],
    )
}

fn decode_row(row: &mut crate::RowDecoder<'_>) -> Result<PendingProfile, crate::RowDecodeError> {
    let marker = row.integer()?;
    let kind = row.text()?;
    let id = row.text()?;
    Ok(PendingProfile { marker, kind, id })
}

/// Decode the outcome of [`profile_pending_statement`].
pub fn decode_profile_pending(
    outcome: Result<Vec<BatchResult>, BatchExecError>,
) -> Result<Option<PendingProfile>, StoreError> {
    PROFILE_PENDING_OP.decode_optional_single_row(outcome, decode_row)
}

/// Decode the outcome of [`pending_profiles_statement`].
pub fn decode_pending_profiles(
    outcome: Result<Vec<BatchResult>, BatchExecError>,
) -> Result<Vec<PendingProfile>, StoreError> {
    PROFILE_PENDING_OP.decode_rows(outcome, decode_row)
}

/// Decode the outcome of [`ack_profile_statement`].
///
/// Mirrors Go's `changedOnce`: `0` means superseded/already cleared, `1` means
/// cleared, and any other count is a schema/driver defect.
pub fn decode_ack_profile(
    outcome: Result<Vec<BatchResult>, BatchExecError>,
) -> Result<bool, StoreError> {
    let results = outcome.map_err(|err| PROFILE_ACK_OP.classify_write_error(err))?;
    let [result] = results.as_slice() else {
        return Err(PROFILE_ACK_OP.defect(format!(
            "batch returned {} results, expected 1",
            results.len()
        )));
    };
    match result.changes {
        0 => Ok(false),
        1 => Ok(true),
        other => {
            Err(PROFILE_ACK_OP.defect(format!("ack_profile changed {other} rows, expected 0 or 1")))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{
        ack_profile_statement, decode_ack_profile, decode_pending_profiles, decode_profile_pending,
        pending_profiles_statement, profile_pending_statement, PendingProfile, SubjectKind,
        CODE_PROFILE_ACK_FAILED, CODE_PROFILE_ACK_REJECTED, CODE_PROFILE_PENDING_FAILED,
        CODE_PROFILE_PENDING_REJECTED,
    };
    use crate::{BatchExecError, BatchResult, SqlValue, StoreError};

    #[test]
    fn subject_kind_round_trips_canonical_literals() {
        for kind in [SubjectKind::User, SubjectKind::Agent, SubjectKind::Org] {
            assert_eq!(SubjectKind::parse(kind.as_str()), Some(kind));
        }
        assert_eq!(SubjectKind::parse("robot"), None);
        assert_eq!(SubjectKind::parse("USER"), None);
    }

    #[test]
    fn sql_statements_match_oracle_contract() {
        let get = profile_pending_statement("user", "u1");
        assert!(get.query.contains("FROM profile_pending"));
        assert!(get.query.contains("subject_kind = ?1 AND subject_id = ?2"));
        assert_eq!(
            get.args,
            vec![
                SqlValue::Text("user".to_owned()),
                SqlValue::Text("u1".to_owned())
            ]
        );

        let list_all = pending_profiles_statement(None, 400);
        assert!(!list_all.query.contains("WHERE marker >"));
        assert!(list_all.query.contains("ORDER BY marker"));
        assert!(list_all.query.contains("LIMIT ?1"));
        assert_eq!(list_all.args, vec![SqlValue::Integer(400)]);

        let list_after = pending_profiles_statement(Some(0), 400);
        assert!(list_after.query.contains("WHERE marker > ?1"));
        assert!(list_after.query.contains("ORDER BY marker"));
        assert!(list_after.query.contains("LIMIT ?2"));
        assert_eq!(
            list_after.args,
            vec![SqlValue::Integer(0), SqlValue::Integer(400)]
        );

        let ack = ack_profile_statement("org", "o1", 7);
        assert!(ack.query.contains("DELETE FROM profile_pending"));
        assert!(ack
            .query
            .contains("subject_kind = ?1 AND subject_id = ?2 AND marker = ?3"));
        assert_eq!(
            ack.args,
            vec![
                SqlValue::Text("org".to_owned()),
                SqlValue::Text("o1".to_owned()),
                SqlValue::Integer(7),
            ]
        );
    }

    #[test]
    fn decoders_handle_valid_empty_and_defective_outcomes() {
        let row = vec![
            SqlValue::Integer(5),
            SqlValue::Text("robot".to_owned()),
            SqlValue::Text("id-1".to_owned()),
        ];
        // Raw invalid kind passes through store so dispatcher marks it ErrMarker.
        assert_eq!(
            decode_profile_pending(Ok(vec![BatchResult {
                changes: 0,
                rows: vec![row.clone()],
            }])),
            Ok(Some(PendingProfile {
                marker: 5,
                kind: "robot".to_owned(),
                id: "id-1".to_owned(),
            }))
        );
        assert_eq!(
            decode_pending_profiles(Ok(vec![BatchResult {
                changes: 0,
                rows: vec![row],
            }])),
            Ok(vec![PendingProfile {
                marker: 5,
                kind: "robot".to_owned(),
                id: "id-1".to_owned(),
            }])
        );
        assert_eq!(
            decode_profile_pending(Ok(vec![BatchResult {
                changes: 0,
                rows: vec![],
            }])),
            Ok(None)
        );
        assert!(matches!(
            decode_pending_profiles(Ok(vec![BatchResult {
                changes: 0,
                rows: vec![vec![SqlValue::Text("bad".to_owned())]],
            }])),
            Err(StoreError::Defect {
                code: CODE_PROFILE_PENDING_REJECTED,
                ..
            })
        ));
        assert!(matches!(
            decode_pending_profiles(Err(BatchExecError::Database("D1_ERROR".to_owned()))),
            Err(StoreError::Unavailable {
                code: CODE_PROFILE_PENDING_FAILED,
                ..
            })
        ));

        assert_eq!(
            decode_ack_profile(Ok(vec![BatchResult {
                changes: 0,
                rows: vec![],
            }])),
            Ok(false)
        );
        assert_eq!(
            decode_ack_profile(Ok(vec![BatchResult {
                changes: 1,
                rows: vec![],
            }])),
            Ok(true)
        );
        assert!(matches!(
            decode_ack_profile(Ok(vec![BatchResult {
                changes: 2,
                rows: vec![],
            }])),
            Err(StoreError::Defect {
                code: CODE_PROFILE_ACK_REJECTED,
                ..
            })
        ));
        assert!(matches!(
            decode_ack_profile(Err(BatchExecError::Database("D1_ERROR".to_owned()))),
            Err(StoreError::Unavailable {
                code: CODE_PROFILE_ACK_FAILED,
                ..
            })
        ));
    }
}
