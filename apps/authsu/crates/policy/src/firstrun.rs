//! Pure decision logic for first-run bootstrap (`POST /api/first-run`).

use core::fmt;

/// Snapshot of where first-run setup stands in the database.
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub struct FirstRunState {
    /// Whether at least one user account exists.
    pub has_users: bool,
    /// Whether at least one invitation of any type exists.
    pub has_invitations: bool,
    /// Whether at least one `first_run` invitation exists.
    pub has_first_run_invitation: bool,
}

/// Publicly reported state of first-run bootstrap setup.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FirstRunStatus {
    /// A valid secret is configured or a first-run invitation exists; no account exists yet.
    InvitationPending,
}

impl FirstRunStatus {
    /// Wire representation sent in `{"status":"..."}`.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::InvitationPending => "invitation_pending",
        }
    }
}

impl fmt::Display for FirstRunStatus {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

/// Pure decision produced from a [`FirstRunState`] snapshot and secret validity
/// for `POST /api/first-run`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FirstRunDecision {
    /// Atomically promote `FIRST_RUN_SECRET` into a single-use admin invitation
    /// and respond `201 Created` (`{"status":"invitation_pending"}`).
    Promote,
    /// A `first_run` invitation already exists with no users; respond `200 OK`
    /// (`{"status":"invitation_pending"}`) with no write.
    AlreadyPending,
    /// At least one user account exists; respond `409 Conflict`
    /// (`invitation_accepted`) with no write.
    Consumed,
    /// Another invitation exists with no users and no `first_run` invitation;
    /// respond `409 Conflict` (`first_run_blocked`) with no write.
    Blocked,
    /// No accounts or invitations exist and `FIRST_RUN_SECRET` is unset or
    /// malformed; respond `500 Internal Server Error` (`missing_secret`) with no write.
    MissingSecret,
}

/// Whether `FIRST_RUN_SECRET` must be consulted to decide `POST /api/first-run` for `state`.
///
/// Once an account or any invitation exists, the secret is never consulted.
#[must_use]
pub const fn needs_secret_check(state: FirstRunState) -> bool {
    !state.has_users && !state.has_invitations && !state.has_first_run_invitation
}

/// Pure decision function for `POST /api/first-run`.
///
/// When [`needs_secret_check`] returns `false`, `has_valid_secret` has no
/// effect on the returned [`FirstRunDecision`].
#[must_use]
pub const fn decide_first_run(state: FirstRunState, has_valid_secret: bool) -> FirstRunDecision {
    match (state, has_valid_secret) {
        (
            FirstRunState {
                has_users: true, ..
            },
            _,
        ) => FirstRunDecision::Consumed,
        (
            FirstRunState {
                has_users: false,
                has_first_run_invitation: true,
                ..
            },
            _,
        ) => FirstRunDecision::AlreadyPending,
        (
            FirstRunState {
                has_users: false,
                has_first_run_invitation: false,
                has_invitations: true,
            },
            _,
        ) => FirstRunDecision::Blocked,
        (
            FirstRunState {
                has_users: false,
                has_first_run_invitation: false,
                has_invitations: false,
            },
            true,
        ) => FirstRunDecision::Promote,
        (
            FirstRunState {
                has_users: false,
                has_first_run_invitation: false,
                has_invitations: false,
            },
            false,
        ) => FirstRunDecision::MissingSecret,
    }
}

#[cfg(test)]
mod tests {
    use super::{
        decide_first_run, needs_secret_check, FirstRunDecision, FirstRunState, FirstRunStatus,
    };

    #[test]
    fn status_wire_strings() {
        assert_eq!(
            FirstRunStatus::InvitationPending.as_str(),
            "invitation_pending"
        );
        assert_eq!(
            FirstRunStatus::InvitationPending.to_string(),
            FirstRunStatus::InvitationPending.as_str()
        );
    }

    #[test]
    fn secret_flag_is_ignored_when_needs_secret_check_is_false() {
        for has_users in [false, true] {
            for has_invitations in [false, true] {
                for has_first_run_invitation in [false, true] {
                    let state = FirstRunState {
                        has_users,
                        has_invitations,
                        has_first_run_invitation,
                    };
                    if !needs_secret_check(state) {
                        assert_eq!(
                            decide_first_run(state, false),
                            decide_first_run(state, true)
                        );
                    }
                }
            }
        }
    }

    #[test]
    fn users_always_close_first_run() {
        for has_invitations in [false, true] {
            for has_first_run_invitation in [false, true] {
                for has_secret in [false, true] {
                    let state = FirstRunState {
                        has_users: true,
                        has_invitations,
                        has_first_run_invitation,
                    };
                    assert_eq!(
                        decide_first_run(state, has_secret),
                        FirstRunDecision::Consumed
                    );
                }
            }
        }
    }

    #[test]
    fn decide_first_run_truth_table_without_users() {
        // Empty DB: depends on secret validity.
        let empty = FirstRunState::default();
        assert!(needs_secret_check(empty));
        assert_eq!(
            decide_first_run(empty, false),
            FirstRunDecision::MissingSecret
        );
        assert_eq!(decide_first_run(empty, true), FirstRunDecision::Promote);

        // Non-first-run invitations only: blocked regardless of secret.
        let non_first_run = FirstRunState {
            has_users: false,
            has_invitations: true,
            has_first_run_invitation: false,
        };
        assert!(!needs_secret_check(non_first_run));
        assert_eq!(
            decide_first_run(non_first_run, false),
            FirstRunDecision::Blocked
        );
        assert_eq!(
            decide_first_run(non_first_run, true),
            FirstRunDecision::Blocked
        );

        // First-run invitation present: already pending regardless of secret or other invitations.
        for has_invitations in [false, true] {
            let state = FirstRunState {
                has_users: false,
                has_invitations,
                has_first_run_invitation: true,
            };
            assert!(!needs_secret_check(state));
            assert_eq!(
                decide_first_run(state, false),
                FirstRunDecision::AlreadyPending
            );
            assert_eq!(
                decide_first_run(state, true),
                FirstRunDecision::AlreadyPending
            );
        }
    }
}
