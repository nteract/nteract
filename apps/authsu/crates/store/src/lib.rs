//! SQL statement builders, typed row decoding, and D1/SQLite error classification.
//!
//! All SQL statements live in this crate. D1's only atomic primitive is a batch
//! that rolls back as a whole; every operation builds a bounded list of
//! [`Statement`]s and decodes the resulting [`BatchResult`]s.
//!
//! This crate has no dependency on `authsu-http`, `authsu-auth`, or features.

pub mod accounts;
pub mod firstrun;
pub mod profile_pending;

use std::borrow::Cow;
use std::future::Future;
use std::pin::Pin;

use serde::{Deserialize, Serialize};
use thiserror::Error;

pub use accounts::{
    create_account_statements, decode_create_account, decode_invitation_offer,
    decode_redeemable_invitation_type, invitation_offer_statement,
    redeemable_invitation_type_statement, CreatedAccount, InvitationOffer, InvitedOrg, NewAccount,
    RegisterAuditClient, CODE_INVITATION_CHECK_FAILED, CODE_INVITATION_CHECK_REJECTED,
    CODE_REGISTRATION_ACCEPT_FAILED, CODE_REGISTRATION_ACCEPT_REJECTED, EVENT_ACCOUNT_REGISTER,
};
pub use authsu_policy::firstrun::FirstRunState;
pub use firstrun::{
    decode_first_run_state, decode_promote_first_run, first_run_state_statement,
    promote_first_run_statements, PromoteFirstRunOutcome, CODE_FIRST_RUN_CHECK_FAILED,
    CODE_FIRST_RUN_CHECK_REJECTED, FIRST_RUN_INVITATION_LABEL, FIRST_RUN_INVITATION_TTL_SECS,
    INVITATION_FIRST_RUN,
};
pub use profile_pending::{
    ack_profile_statement, decode_ack_profile, decode_pending_profiles, decode_profile_pending,
    pending_profiles_statement, profile_pending_statement, PendingProfile, SubjectKind,
    CODE_PROFILE_ACK_FAILED, CODE_PROFILE_ACK_REJECTED, CODE_PROFILE_PENDING_FAILED,
    CODE_PROFILE_PENDING_REJECTED, SUBJECT_AGENT, SUBJECT_ORG, SUBJECT_USER,
};

/// Failure returned by a [`BatchExec`] port implementation.
#[derive(Debug, Clone, PartialEq, Eq, Error)]
pub enum BatchExecError {
    /// Error returned by D1 / SQLite while executing the batch.
    #[error("database error: {0}")]
    Database(String),
    /// Serialization, deserialization, or host-bridge contract failure.
    #[error("batch protocol error: {0}")]
    Protocol(String),
}

/// Boxed future returned by [`BatchExec::exec`].
pub type BatchFuture<'a> =
    Pin<Box<dyn Future<Output = Result<Vec<BatchResult>, BatchExecError>> + 'a>>;

/// Asynchronous D1 / SQLite atomic batch execution port.
///
/// Implemented by `authsu-worker` over Cloudflare D1's `env.DB.batch(...)`
/// Promise and by host tests over in-memory `rusqlite` or fakes.
pub trait BatchExec {
    /// Execute `statements` atomically as one batch.
    fn exec<'a>(&'a self, statements: &'a [Statement]) -> BatchFuture<'a>;
}

/// High-level typed database store over a [`BatchExec`] port.
#[derive(Clone, Copy)]
pub struct Store<'a> {
    exec: &'a dyn BatchExec,
}

impl<'a> Store<'a> {
    /// Wrap a [`BatchExec`] port.
    #[must_use]
    pub const fn new(exec: &'a dyn BatchExec) -> Self {
        Self { exec }
    }
}

/// A single bound SQL value passed to or returned from D1/SQLite.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", content = "value", rename_all = "snake_case")]
pub enum SqlValue {
    /// SQL `NULL`.
    Null,
    /// SQL `INTEGER` (safe JS integer range `-(2^53 - 1)..=(2^53 - 1)`).
    Integer(i64),
    /// SQL `REAL`.
    Real(f64),
    /// SQL `TEXT`.
    Text(String),
    /// SQL `BLOB`.
    Blob(Vec<u8>),
}

impl SqlValue {
    /// Human-readable SQL type name for diagnostic messages.
    #[must_use]
    pub const fn kind(&self) -> &'static str {
        match self {
            Self::Null => "null",
            Self::Integer(_) => "integer",
            Self::Real(_) => "real",
            Self::Text(_) => "text",
            Self::Blob(_) => "blob",
        }
    }
}

/// One parameterized SQL statement in a D1 batch.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Statement {
    /// Parameterized SQL query using `?` placeholders.
    pub query: Cow<'static, str>,
    /// Positional bound arguments.
    pub args: Vec<SqlValue>,
}

impl Statement {
    /// Construct a static SQL statement with positional arguments.
    #[must_use]
    pub fn new(query: &'static str, args: Vec<SqlValue>) -> Self {
        Self {
            query: Cow::Borrowed(query),
            args,
        }
    }
}

/// Outcome of executing a single statement within a D1 batch.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct BatchResult {
    /// Number of rows inserted, updated, or deleted.
    #[serde(default)]
    pub changes: i64,
    /// Returned rows in column order.
    #[serde(default)]
    pub rows: Vec<Vec<SqlValue>>,
}

/// Classified SQLite / D1 batch failure.
#[derive(Debug, Clone, PartialEq, Eq, Error)]
pub enum BatchFailure {
    /// `UNIQUE`, `PRIMARY KEY`, or `NOT NULL` constraint failure (business conflict).
    #[error("write conflicts with existing data: {0}")]
    Conflict(String),
    /// `CHECK`, `FOREIGN KEY`, or generic `SQLITE_CONSTRAINT` failure (schema defect).
    #[error("write violates a schema rule: {0}")]
    Rejected(String),
    /// Transient / infrastructure D1 failure.
    #[error("database unavailable: {0}")]
    Unavailable(String),
}

/// Classified store operation error (transport-agnostic; mapped to an HTTP error
/// at the `auth` / feature boundary).
#[derive(Debug, Clone, PartialEq, Eq, Error)]
pub enum StoreError {
    /// Transient D1 / infrastructure failure (maps to HTTP 503).
    #[error("{code}: {message}: {cause}")]
    Unavailable {
        /// Stable operation failure code.
        code: &'static str,
        /// Fixed client-safe description.
        message: &'static str,
        /// Internal diagnostic cause (logged only).
        cause: String,
    },
    /// Schema rejection or malformed row shape (maps to redacted HTTP 500).
    #[error("{code}: {cause}")]
    Defect {
        /// Stable operation defect code (logged only; client sees `"internal"`).
        code: &'static str,
        /// Internal diagnostic cause (logged only).
        cause: String,
    },
    /// Business write conflict (`UNIQUE`, `PRIMARY KEY`, `NOT NULL`).
    #[error("conflict: {cause}")]
    Conflict {
        /// Internal diagnostic cause.
        cause: String,
    },
}

/// Classify a raw D1 / SQLite error message into a [`BatchFailure`].
///
/// D1 reports constraint violations in the error text as
/// `SQLITE_CONSTRAINT (extended: <code>)`. `UNIQUE`, `PRIMARYKEY`, and
/// `NOTNULL` map to [`BatchFailure::Conflict`]; all other `SQLITE_CONSTRAINT*`
/// errors (`CHECK`, `FOREIGNKEY`, generic) map to [`BatchFailure::Rejected`].
#[must_use]
pub fn classify_sqlite_error(message: &str) -> BatchFailure {
    if message.contains("SQLITE_CONSTRAINT_UNIQUE")
        || message.contains("SQLITE_CONSTRAINT_PRIMARYKEY")
        || message.contains("SQLITE_CONSTRAINT_NOTNULL")
    {
        BatchFailure::Conflict(message.to_owned())
    } else if message.contains("SQLITE_CONSTRAINT") {
        BatchFailure::Rejected(message.to_owned())
    } else {
        BatchFailure::Unavailable(message.to_owned())
    }
}

/// Metadata for classifying infrastructure and shape errors of one store operation.
#[derive(Debug, Clone, Copy)]
pub(crate) struct OpMeta {
    pub failed_code: &'static str,
    pub rejected_code: &'static str,
    pub unavailable_message: &'static str,
}

impl OpMeta {
    #[must_use]
    pub fn unavailable(self, cause: impl Into<String>) -> StoreError {
        StoreError::Unavailable {
            code: self.failed_code,
            message: self.unavailable_message,
            cause: cause.into(),
        }
    }

    #[must_use]
    pub fn defect(self, cause: impl Into<String>) -> StoreError {
        StoreError::Defect {
            code: self.rejected_code,
            cause: cause.into(),
        }
    }

    /// Map a [`BatchExecError`] into a classified [`StoreError`] for a read
    /// operation where SQLite constraint errors are internal defects and
    /// database or host-bridge/protocol failures are transient unavailability.
    #[must_use]
    pub fn classify_read_error(self, err: BatchExecError) -> StoreError {
        match err {
            BatchExecError::Protocol(msg) => self.unavailable(msg),
            BatchExecError::Database(raw) => match classify_sqlite_error(&raw) {
                BatchFailure::Rejected(msg) | BatchFailure::Conflict(msg) => self.defect(msg),
                BatchFailure::Unavailable(msg) => self.unavailable(msg),
            },
        }
    }

    /// Map a [`BatchExecError`] into a classified [`StoreError`] for a write
    /// operation where `UNIQUE`, `PRIMARY KEY`, and `NOT NULL` are conflicts,
    /// other constraint errors are defects, and transport/protocol errors are
    /// transient unavailability.
    #[must_use]
    pub fn classify_write_error(self, err: BatchExecError) -> StoreError {
        match err {
            BatchExecError::Protocol(msg) => self.unavailable(msg),
            BatchExecError::Database(raw) => match classify_sqlite_error(&raw) {
                BatchFailure::Conflict(cause) => StoreError::Conflict { cause },
                BatchFailure::Rejected(msg) => self.defect(msg),
                BatchFailure::Unavailable(msg) => self.unavailable(msg),
            },
        }
    }

    /// Decode a single-statement read returning zero or one row.
    pub fn decode_optional_single_row<T>(
        self,
        outcome: Result<Vec<BatchResult>, BatchExecError>,
        decode: impl FnOnce(&mut RowDecoder<'_>) -> Result<T, RowDecodeError>,
    ) -> Result<Option<T>, StoreError> {
        let results = outcome.map_err(|err| self.classify_read_error(err))?;

        let [result] = results.as_slice() else {
            return Err(self.defect(format!(
                "batch returned {} results, expected 1",
                results.len()
            )));
        };

        match result.rows.as_slice() {
            [] => Ok(None),
            [row] => {
                let mut decoder = RowDecoder::new(row);
                let value = decode(&mut decoder).map_err(|e| self.defect(e.to_string()))?;
                decoder.finish().map_err(|e| self.defect(e.to_string()))?;
                Ok(Some(value))
            }
            rows => Err(self.defect(format!(
                "statement returned {} rows, expected 0 or 1",
                rows.len()
            ))),
        }
    }

    /// Decode a single-statement, single-row read batch outcome and verify that
    /// every column in the row was consumed.
    pub fn decode_single_row<T>(
        self,
        outcome: Result<Vec<BatchResult>, BatchExecError>,
        decode: impl FnOnce(&mut RowDecoder<'_>) -> Result<T, RowDecodeError>,
    ) -> Result<T, StoreError> {
        let results = outcome.map_err(|err| self.classify_read_error(err))?;

        let [result] = results.as_slice() else {
            return Err(self.defect(format!(
                "batch returned {} results, expected 1",
                results.len()
            )));
        };

        let [row] = result.rows.as_slice() else {
            return Err(self.defect(format!(
                "statement returned {} rows, expected 1",
                result.rows.len()
            )));
        };

        let mut decoder = RowDecoder::new(row);
        let value = decode(&mut decoder).map_err(|e| self.defect(e.to_string()))?;
        decoder.finish().map_err(|e| self.defect(e.to_string()))?;
        Ok(value)
    }

    /// Decode a single-statement read returning zero or more rows and verify that
    /// every column in every row was consumed.
    pub fn decode_rows<T>(
        self,
        outcome: Result<Vec<BatchResult>, BatchExecError>,
        mut decode: impl FnMut(&mut RowDecoder<'_>) -> Result<T, RowDecodeError>,
    ) -> Result<Vec<T>, StoreError> {
        let results = outcome.map_err(|err| self.classify_read_error(err))?;

        let [result] = results.as_slice() else {
            return Err(self.defect(format!(
                "batch returned {} results, expected 1",
                results.len()
            )));
        };

        let mut out = Vec::with_capacity(result.rows.len());
        for row in &result.rows {
            let mut decoder = RowDecoder::new(row);
            let value = decode(&mut decoder).map_err(|e| self.defect(e.to_string()))?;
            decoder.finish().map_err(|e| self.defect(e.to_string()))?;
            out.push(value);
        }
        Ok(out)
    }
}

/// Row decoding failure (always treated as an internal defect).
#[derive(Debug, Clone, PartialEq, Eq, Error)]
pub enum RowDecodeError {
    /// Expected another column, but the row ended early.
    #[error("column {index} is missing: row has {len} columns")]
    MissingColumn {
        /// Zero-based column index requested.
        index: usize,
        /// Actual number of columns in the row.
        len: usize,
    },
    /// Row had extra unread columns.
    #[error("row has {actual} columns, expected {expected}")]
    ExtraColumns {
        /// Actual number of columns in the row.
        actual: usize,
        /// Expected number of columns.
        expected: usize,
    },
    /// Column had an unexpected SQL value type or domain value.
    #[error("column {index}: expected {expected}, got {actual}")]
    TypeMismatch {
        /// Zero-based column index.
        index: usize,
        /// Human-readable expected type.
        expected: &'static str,
        /// Human-readable actual type/value.
        actual: String,
    },
}

/// Left-to-right typed decoder for one SQL result row.
#[derive(Debug)]
pub struct RowDecoder<'a> {
    values: &'a [SqlValue],
    index: usize,
}

impl<'a> RowDecoder<'a> {
    /// Start decoding `values`.
    #[must_use]
    pub const fn new(values: &'a [SqlValue]) -> Self {
        Self { values, index: 0 }
    }

    fn next_value(&mut self) -> Result<(usize, &'a SqlValue), RowDecodeError> {
        let index = self.index;
        let value = self
            .values
            .get(index)
            .ok_or(RowDecodeError::MissingColumn {
                index,
                len: self.values.len(),
            })?;
        self.index += 1;
        Ok((index, value))
    }

    /// Decode a NOT NULL `TEXT` column.
    pub fn text(&mut self) -> Result<String, RowDecodeError> {
        let (index, value) = self.next_value()?;
        match value {
            SqlValue::Text(s) => Ok(s.clone()),
            other => Err(RowDecodeError::TypeMismatch {
                index,
                expected: "text",
                actual: other.kind().to_owned(),
            }),
        }
    }

    /// Decode a nullable `TEXT` column.
    pub fn opt_text(&mut self) -> Result<Option<String>, RowDecodeError> {
        let (index, value) = self.next_value()?;
        match value {
            SqlValue::Null => Ok(None),
            SqlValue::Text(s) => Ok(Some(s.clone())),
            other => Err(RowDecodeError::TypeMismatch {
                index,
                expected: "text or null",
                actual: other.kind().to_owned(),
            }),
        }
    }

    /// Decode a NOT NULL `INTEGER` column.
    pub fn integer(&mut self) -> Result<i64, RowDecodeError> {
        let (index, value) = self.next_value()?;
        match value {
            SqlValue::Integer(n) => Ok(*n),
            other => Err(RowDecodeError::TypeMismatch {
                index,
                expected: "integer",
                actual: other.kind().to_owned(),
            }),
        }
    }

    /// Decode a SQLite boolean (`0` or `1` integer) column.
    pub fn boolean(&mut self) -> Result<bool, RowDecodeError> {
        let (index, value) = self.next_value()?;
        match value {
            SqlValue::Integer(0) => Ok(false),
            SqlValue::Integer(1) => Ok(true),
            SqlValue::Integer(n) => Err(RowDecodeError::TypeMismatch {
                index,
                expected: "0 or 1",
                actual: format!("integer({n})"),
            }),
            other => Err(RowDecodeError::TypeMismatch {
                index,
                expected: "0 or 1",
                actual: other.kind().to_owned(),
            }),
        }
    }

    /// Verify that every column in the row was consumed.
    pub fn finish(self) -> Result<(), RowDecodeError> {
        if self.index != self.values.len() {
            return Err(RowDecodeError::ExtraColumns {
                actual: self.values.len(),
                expected: self.index,
            });
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::{classify_sqlite_error, BatchFailure, RowDecodeError, RowDecoder, SqlValue};

    #[test]
    fn classifies_sqlite_errors() {
        assert!(matches!(
            classify_sqlite_error("SQLITE_CONSTRAINT_UNIQUE: users.id"),
            BatchFailure::Conflict(_)
        ));
        assert!(matches!(
            classify_sqlite_error("SQLITE_CONSTRAINT_PRIMARYKEY"),
            BatchFailure::Conflict(_)
        ));
        assert!(matches!(
            classify_sqlite_error("SQLITE_CONSTRAINT_NOTNULL"),
            BatchFailure::Conflict(_)
        ));
        assert!(matches!(
            classify_sqlite_error("SQLITE_CONSTRAINT_CHECK: orgs"),
            BatchFailure::Rejected(_)
        ));
        assert!(matches!(
            classify_sqlite_error("SQLITE_CONSTRAINT_FOREIGNKEY"),
            BatchFailure::Rejected(_)
        ));
        assert!(matches!(
            classify_sqlite_error("D1_ERROR: overloaded"),
            BatchFailure::Unavailable(_)
        ));
    }

    #[test]
    fn row_decoder_enforces_types_and_column_count() -> Result<(), RowDecodeError> {
        let row = [
            SqlValue::Integer(42),
            SqlValue::Integer(0),
            SqlValue::Integer(1),
            SqlValue::Text("hello".to_owned()),
            SqlValue::Null,
        ];
        let mut dec = RowDecoder::new(&row);
        assert_eq!(dec.integer()?, 42);
        assert!(!dec.boolean()?);
        assert!(dec.boolean()?);
        assert_eq!(dec.opt_text()?, Some("hello".to_owned()));
        assert_eq!(dec.opt_text()?, None);
        dec.finish()?;

        let mut bad_opt = RowDecoder::new(&[SqlValue::Integer(7)]);
        assert!(matches!(
            bad_opt.opt_text(),
            Err(RowDecodeError::TypeMismatch { index: 0, .. })
        ));

        let mut short = RowDecoder::new(&[SqlValue::Integer(1)]);
        assert!(short.boolean()?);
        assert_eq!(
            short.integer(),
            Err(RowDecodeError::MissingColumn { index: 1, len: 1 })
        );

        let mut extra = RowDecoder::new(&[SqlValue::Integer(0), SqlValue::Null]);
        assert!(!extra.boolean()?);
        assert_eq!(
            extra.finish(),
            Err(RowDecodeError::ExtraColumns {
                actual: 2,
                expected: 1,
            })
        );

        let mut bad_bool = RowDecoder::new(&[SqlValue::Integer(2)]);
        assert!(matches!(
            bad_bool.boolean(),
            Err(RowDecodeError::TypeMismatch { index: 0, .. })
        ));
        Ok(())
    }

    #[test]
    fn classify_write_error_maps_all_failure_variants() {
        use super::{BatchExecError, OpMeta, StoreError};

        const OP: OpMeta = OpMeta {
            failed_code: "op_failed",
            rejected_code: "op_rejected",
            unavailable_message: "try later",
        };

        let cases = [
            (
                "unique",
                BatchExecError::Database("SQLITE_CONSTRAINT_UNIQUE: secrets.hash".to_owned()),
                StoreError::Conflict {
                    cause: "SQLITE_CONSTRAINT_UNIQUE: secrets.hash".to_owned(),
                },
            ),
            (
                "primary key",
                BatchExecError::Database("SQLITE_CONSTRAINT_PRIMARYKEY: secrets.id".to_owned()),
                StoreError::Conflict {
                    cause: "SQLITE_CONSTRAINT_PRIMARYKEY: secrets.id".to_owned(),
                },
            ),
            (
                "not null",
                BatchExecError::Database("SQLITE_CONSTRAINT_NOTNULL: invitations.type".to_owned()),
                StoreError::Conflict {
                    cause: "SQLITE_CONSTRAINT_NOTNULL: invitations.type".to_owned(),
                },
            ),
            (
                "check",
                BatchExecError::Database("SQLITE_CONSTRAINT_CHECK: invitations".to_owned()),
                StoreError::Defect {
                    code: "op_rejected",
                    cause: "SQLITE_CONSTRAINT_CHECK: invitations".to_owned(),
                },
            ),
            (
                "foreign key",
                BatchExecError::Database("SQLITE_CONSTRAINT_FOREIGNKEY".to_owned()),
                StoreError::Defect {
                    code: "op_rejected",
                    cause: "SQLITE_CONSTRAINT_FOREIGNKEY".to_owned(),
                },
            ),
            (
                "generic constraint",
                BatchExecError::Database("SQLITE_CONSTRAINT: trigger".to_owned()),
                StoreError::Defect {
                    code: "op_rejected",
                    cause: "SQLITE_CONSTRAINT: trigger".to_owned(),
                },
            ),
            (
                "transient db error",
                BatchExecError::Database("D1_ERROR: overloaded".to_owned()),
                StoreError::Unavailable {
                    code: "op_failed",
                    message: "try later",
                    cause: "D1_ERROR: overloaded".to_owned(),
                },
            ),
            (
                "protocol error",
                BatchExecError::Protocol("decode batch result".to_owned()),
                StoreError::Unavailable {
                    code: "op_failed",
                    message: "try later",
                    cause: "decode batch result".to_owned(),
                },
            ),
        ];

        for (name, input, expected) in cases {
            assert_eq!(OP.classify_write_error(input), expected, "case {name:?}");
        }
    }
}
