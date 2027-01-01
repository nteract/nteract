//! Shared helpers for SQLite integration tests in `authsu-app`.

use authsu_app::store::BatchExecError;

/// Translate a `rusqlite::Error` into a [`BatchExecError`] using D1's
/// `SQLITE_CONSTRAINT_*` extended error tags so store classification behaves
/// the same in host SQLite tests as against Cloudflare D1.
pub fn map_rusqlite_error(err: rusqlite::Error) -> BatchExecError {
    if let rusqlite::Error::SqliteFailure(ffi, ref msg) = err {
        if ffi.code == rusqlite::ErrorCode::ConstraintViolation {
            let tag = match ffi.extended_code {
                2067 => "SQLITE_CONSTRAINT_UNIQUE",
                1555 => "SQLITE_CONSTRAINT_PRIMARYKEY",
                1299 => "SQLITE_CONSTRAINT_NOTNULL",
                275 => "SQLITE_CONSTRAINT_CHECK",
                787 => "SQLITE_CONSTRAINT_FOREIGNKEY",
                _ => "SQLITE_CONSTRAINT",
            };
            return BatchExecError::Database(format!("{tag}: {}", msg.as_deref().unwrap_or("")));
        }
    }
    BatchExecError::Database(err.to_string())
}
