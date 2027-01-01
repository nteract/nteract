//! Pure role and invitation-type policy for passkey registration.

/// Platform administrator role (`users.role`).
pub const ROLE_ADMIN: &str = "admin";

/// Ordinary member role (`users.role`).
pub const ROLE_MEMBER: &str = "member";

/// `invitations.type` for the first-run bootstrap invitation.
pub const INVITATION_FIRST_RUN: &str = "first_run";

/// `invitations.type` that grants [`ROLE_MEMBER`].
pub const INVITATION_MEMBER: &str = "member";

/// `invitations.type` that grants [`ROLE_ADMIN`].
pub const INVITATION_ADMIN: &str = "admin";

/// `orgs.kind` for a standard organization.
pub const ORG_KIND_STANDARD: &str = "standard";

/// `invitation_orgs.role` for an organization member.
pub const ORG_ROLE_MEMBER: &str = "member";

/// `invitation_orgs.role` for an organization administrator.
pub const ORG_ROLE_ADMIN: &str = "admin";

/// Map an `invitations.type` string to the account role it grants, or `None`
/// for any unrecognized type.
#[must_use]
pub fn role_for_invitation(invitation_type: &str) -> Option<&'static str> {
    match invitation_type {
        INVITATION_FIRST_RUN | INVITATION_ADMIN => Some(ROLE_ADMIN),
        INVITATION_MEMBER => Some(ROLE_MEMBER),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::{
        role_for_invitation, INVITATION_ADMIN, INVITATION_FIRST_RUN, INVITATION_MEMBER, ROLE_ADMIN,
        ROLE_MEMBER,
    };

    #[test]
    fn maps_known_invitation_types_to_roles() {
        assert_eq!(role_for_invitation(INVITATION_FIRST_RUN), Some(ROLE_ADMIN));
        assert_eq!(role_for_invitation(INVITATION_ADMIN), Some(ROLE_ADMIN));
        assert_eq!(role_for_invitation(INVITATION_MEMBER), Some(ROLE_MEMBER));
    }

    #[test]
    fn rejects_unknown_invitation_types() {
        for unknown in ["", "recovery", "owner", "ADMIN", "member "] {
            assert_eq!(role_for_invitation(unknown), None);
        }
    }
}
