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

/// Recognized platform account role (`users.role`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum Role {
    /// Platform administrator.
    Admin,
    /// Ordinary member.
    Member,
}

impl Role {
    /// Canonical database and wire representation.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Admin => ROLE_ADMIN,
            Self::Member => ROLE_MEMBER,
        }
    }
}

/// Recognized `invitations.type` values.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum InvitationType {
    /// First-run bootstrap invitation (grants [`Role::Admin`]).
    FirstRun,
    /// Invitation granting [`Role::Member`].
    Member,
    /// Invitation granting [`Role::Admin`].
    Admin,
}

impl InvitationType {
    /// Parse a raw `invitations.type` string, or return `None` if unrecognized.
    #[must_use]
    pub fn parse(raw: &str) -> Option<Self> {
        match raw {
            INVITATION_FIRST_RUN => Some(Self::FirstRun),
            INVITATION_MEMBER => Some(Self::Member),
            INVITATION_ADMIN => Some(Self::Admin),
            _ => None,
        }
    }

    /// Canonical database representation.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::FirstRun => INVITATION_FIRST_RUN,
            Self::Member => INVITATION_MEMBER,
            Self::Admin => INVITATION_ADMIN,
        }
    }

    /// Platform account role granted by redeeming this invitation type.
    #[must_use]
    pub const fn role(self) -> Role {
        match self {
            Self::FirstRun | Self::Admin => Role::Admin,
            Self::Member => Role::Member,
        }
    }
}

/// Recognized `invitation_orgs.role` values.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum OrgRole {
    /// Organization member.
    Member,
    /// Organization administrator.
    Admin,
}

impl OrgRole {
    /// Parse a raw `invitation_orgs.role` string, or return `None` if unrecognized.
    #[must_use]
    pub fn parse(raw: &str) -> Option<Self> {
        match raw {
            ORG_ROLE_MEMBER => Some(Self::Member),
            ORG_ROLE_ADMIN => Some(Self::Admin),
            _ => None,
        }
    }

    /// Canonical database and wire representation.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Member => ORG_ROLE_MEMBER,
            Self::Admin => ORG_ROLE_ADMIN,
        }
    }
}

/// Map an `invitations.type` string to the account role it grants, or `None`
/// for any unrecognized type.
#[must_use]
pub fn role_for_invitation(invitation_type: &str) -> Option<&'static str> {
    InvitationType::parse(invitation_type).map(|t| t.role().as_str())
}

#[cfg(test)]
mod tests {
    use super::{
        role_for_invitation, InvitationType, OrgRole, Role, INVITATION_ADMIN, INVITATION_FIRST_RUN,
        INVITATION_MEMBER, ORG_ROLE_ADMIN, ORG_ROLE_MEMBER, ROLE_ADMIN, ROLE_MEMBER,
    };

    #[test]
    fn maps_known_invitation_types_to_roles() {
        assert_eq!(
            InvitationType::parse(INVITATION_FIRST_RUN),
            Some(InvitationType::FirstRun)
        );
        assert_eq!(
            InvitationType::parse(INVITATION_ADMIN),
            Some(InvitationType::Admin)
        );
        assert_eq!(
            InvitationType::parse(INVITATION_MEMBER),
            Some(InvitationType::Member)
        );

        assert_eq!(InvitationType::FirstRun.as_str(), INVITATION_FIRST_RUN);
        assert_eq!(InvitationType::Admin.as_str(), INVITATION_ADMIN);
        assert_eq!(InvitationType::Member.as_str(), INVITATION_MEMBER);

        assert_eq!(InvitationType::FirstRun.role(), Role::Admin);
        assert_eq!(InvitationType::Admin.role(), Role::Admin);
        assert_eq!(InvitationType::Member.role(), Role::Member);

        assert_eq!(Role::Admin.as_str(), ROLE_ADMIN);
        assert_eq!(Role::Member.as_str(), ROLE_MEMBER);

        assert_eq!(role_for_invitation(INVITATION_FIRST_RUN), Some(ROLE_ADMIN));
        assert_eq!(role_for_invitation(INVITATION_ADMIN), Some(ROLE_ADMIN));
        assert_eq!(role_for_invitation(INVITATION_MEMBER), Some(ROLE_MEMBER));
    }

    #[test]
    fn parses_known_org_roles_and_rejects_unknown_values() {
        assert_eq!(OrgRole::parse(ORG_ROLE_MEMBER), Some(OrgRole::Member));
        assert_eq!(OrgRole::parse(ORG_ROLE_ADMIN), Some(OrgRole::Admin));
        assert_eq!(OrgRole::Member.as_str(), ORG_ROLE_MEMBER);
        assert_eq!(OrgRole::Admin.as_str(), ORG_ROLE_ADMIN);

        for unknown in ["", "owner", "ADMIN", "member ", "superadmin"] {
            assert_eq!(OrgRole::parse(unknown), None);
        }
    }

    #[test]
    fn rejects_unknown_invitation_types() {
        for unknown in ["", "recovery", "owner", "ADMIN", "member "] {
            assert_eq!(InvitationType::parse(unknown), None);
            assert_eq!(role_for_invitation(unknown), None);
        }
    }
}
