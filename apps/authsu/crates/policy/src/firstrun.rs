//! Pure decision logic for first-run bootstrap status.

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
    /// No valid `FIRST_RUN_SECRET` is configured and no accounts or invitations exist.
    MissingSecret,
    /// A valid secret is configured or a first-run invitation exists; no account exists yet.
    InvitationPending,
    /// At least one user account exists; bootstrap is permanently closed.
    InvitationAccepted,
}

impl FirstRunStatus {
    /// Wire representation sent in `{"status":"..."}`.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::MissingSecret => "missing_secret",
            Self::InvitationPending => "invitation_pending",
            Self::InvitationAccepted => "invitation_accepted",
        }
    }
}

impl fmt::Display for FirstRunStatus {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

/// Pure decision produced from a [`FirstRunState`] snapshot and secret validity.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FirstRunDecision {
    /// Respond `200 OK` with the given status.
    Status(FirstRunStatus),
    /// Respond `409 Conflict` (`first_run_blocked`).
    Blocked,
}

/// Whether `FIRST_RUN_SECRET` must be consulted to decide status for `state`.
///
/// Once an account or any invitation exists, the secret is never consulted.
#[must_use]
pub const fn needs_secret_check(state: FirstRunState) -> bool {
    !state.has_users && !state.has_invitations && !state.has_first_run_invitation
}

/// Pure decision function for first-run status.
///
/// When [`needs_secret_check`] returns `false`, `has_valid_secret` has no
/// effect on the returned [`FirstRunDecision`].
#[must_use]
pub const fn decide_status(state: FirstRunState, has_valid_secret: bool) -> FirstRunDecision {
    match (state, has_valid_secret) {
        (
            FirstRunState {
                has_users: true, ..
            },
            _,
        ) => FirstRunDecision::Status(FirstRunStatus::InvitationAccepted),
        (
            FirstRunState {
                has_users: false,
                has_first_run_invitation: true,
                ..
            },
            _,
        ) => FirstRunDecision::Status(FirstRunStatus::InvitationPending),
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
        ) => FirstRunDecision::Status(FirstRunStatus::InvitationPending),
        (
            FirstRunState {
                has_users: false,
                has_first_run_invitation: false,
                has_invitations: false,
            },
            false,
        ) => FirstRunDecision::Status(FirstRunStatus::MissingSecret),
    }
}

#[cfg(test)]
mod tests {
    use super::{
        decide_status, needs_secret_check, FirstRunDecision, FirstRunState, FirstRunStatus,
    };

    #[test]
    fn status_wire_strings() {
        assert_eq!(FirstRunStatus::MissingSecret.as_str(), "missing_secret");
        assert_eq!(
            FirstRunStatus::InvitationPending.as_str(),
            "invitation_pending"
        );
        assert_eq!(
            FirstRunStatus::InvitationAccepted.as_str(),
            "invitation_accepted"
        );
        assert_eq!(
            FirstRunStatus::MissingSecret.to_string(),
            FirstRunStatus::MissingSecret.as_str()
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
                        assert_eq!(decide_status(state, false), decide_status(state, true));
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
                        decide_status(state, has_secret),
                        FirstRunDecision::Status(FirstRunStatus::InvitationAccepted)
                    );
                }
            }
        }
    }

    #[test]
    fn decide_status_truth_table_without_users() {
        // Empty DB: depends on secret validity.
        let empty = FirstRunState::default();
        assert!(needs_secret_check(empty));
        assert_eq!(
            decide_status(empty, false),
            FirstRunDecision::Status(FirstRunStatus::MissingSecret)
        );
        assert_eq!(
            decide_status(empty, true),
            FirstRunDecision::Status(FirstRunStatus::InvitationPending)
        );

        // Non-first-run invitations only: blocked regardless of secret.
        let non_first_run = FirstRunState {
            has_users: false,
            has_invitations: true,
            has_first_run_invitation: false,
        };
        assert!(!needs_secret_check(non_first_run));
        assert_eq!(
            decide_status(non_first_run, false),
            FirstRunDecision::Blocked
        );
        assert_eq!(
            decide_status(non_first_run, true),
            FirstRunDecision::Blocked
        );

        // First-run invitation present: pending regardless of secret or other invitations.
        for has_invitations in [false, true] {
            let state = FirstRunState {
                has_users: false,
                has_invitations,
                has_first_run_invitation: true,
            };
            assert!(!needs_secret_check(state));
            assert_eq!(
                decide_status(state, false),
                FirstRunDecision::Status(FirstRunStatus::InvitationPending)
            );
            assert_eq!(
                decide_status(state, true),
                FirstRunDecision::Status(FirstRunStatus::InvitationPending)
            );
        }
    }
}
