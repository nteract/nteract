import { useId } from "react";
import { Button } from "@/components/ui/button";
import { Notice } from "@/components/ui/notice";
import { ROLE_LABELS } from "./sharing-roles.ts";

export type LinkAccessOption = {
  value: string;
  label: string;
  kind?: "domain" | "organization" | "signed-in";
  id?: string;
  disabled?: boolean;
};
export type LinkAccessProjection = {
  selected: string;
  options: LinkAccessOption[];
  role: string | null;
  organization?: { id?: string; name: string; role: string } | null;
  domain?: string | null;
  signedIn?: boolean;
  unverified?: boolean;
  narrowOnly?: boolean;
  expired?: { kind: "domain" | "organization"; name?: string } | null;
};
export type LinkAccessChange =
  | { action: "set_domain_view"; domain: string | null; role?: string }
  | { action: "set_organization_access"; organization_id: string | null; role?: string }
  | { action: "set_signed_in_link"; role: string | null };
export type LinkAccessProps = {
  linkAccess: LinkAccessProjection;
  resource: string;
  inherited?: boolean;
  busy?: boolean;
  refreshing?: boolean;
  onChange: (change: LinkAccessChange) => void;
  onRefresh: () => void;
};

const ROLE_MAP: Record<string, string> = ROLE_LABELS;

const roleLabel = (role: string | null | undefined) =>
  (role && ROLE_MAP[role]) ?? ROLE_LABELS.viewer;
/** Grantable roles, weakest first. */
const ROLES = Object.keys(ROLE_LABELS);

/**
 * The owner's "Link access" control for a Page or a Project: Restricted, then
 * each organization, each company domain and anyone signed in, from `linkAccess`
 * (`linkAccessProjection` in sharing-projection.ts), and the role the stored
 * audience gives. `resource` names what is shared ("Page" or "Project").
 * `inherited` is true when people also reach it through a parent Page or a
 * Project, so Restricted doesn't claim to keep them out.
 * `onChange` receives the sharing action to send: choosing an audience sets
 * it at the stored audience's role or Can view, choosing a role sets it on
 * the stored audience, and Restricted clears whichever audience is stored.
 * Anyone signed in can view or comment, never edit.
 * When the owner can't prove a stored company domain now (`narrowOnly`), only
 * lower roles are offered, as the host allows.
 * `onRefresh` reads sharing again after the owner signs in again in another
 * tab.
 */
export function LinkAccess({
  linkAccess,
  resource,
  inherited,
  busy,
  refreshing,
  onChange,
  onRefresh,
}: LinkAccessProps) {
  const id = useId();

  const grant = (option: LinkAccessOption, role: string): LinkAccessChange =>
    option.kind === "domain"
      ? { action: "set_domain_view", domain: option.value, role }
      : option.kind === "signed-in"
        ? { action: "set_signed_in_link", role }
        : { action: "set_organization_access", organization_id: option.id ?? null, role };

  function choose(selected: string) {
    const option = linkAccess.options.find((candidate) => candidate.value === selected);
    if (!option?.kind)
      return onChange(
        linkAccess.organization
          ? { action: "set_organization_access", organization_id: null }
          : linkAccess.signedIn
            ? { action: "set_signed_in_link", role: null }
            : { action: "set_domain_view", domain: null },
      );
    onChange(grant(option, linkAccess.role ?? "viewer"));
  }

  function chooseRole(role: string) {
    const option = linkAccess.options.find((candidate) => candidate.value === linkAccess.selected);
    if (option?.kind) onChange(grant(option, role));
  }
  const currentRole = linkAccess.role;
  return (
    <section className="page-domain-sharing" aria-labelledby={id}>
      <label id={id} htmlFor={`${id}-select`}>
        Link access
      </label>
      <select
        id={`${id}-select`}
        value={linkAccess.selected}
        disabled={busy}
        onChange={(event) => choose(event.target.value)}
      >
        {linkAccess.options.map(({ value, label, disabled }) => (
          <option key={value} value={value} disabled={disabled}>
            {label}
          </option>
        ))}
      </select>
      {currentRole && (
        <>
          <label htmlFor={`${id}-role`}>
            {linkAccess.organization ? "Members can" : "People can"}
          </label>
          <select
            id={`${id}-role`}
            className="page-organization-role"
            value={currentRole}
            disabled={busy || (linkAccess.unverified && !linkAccess.narrowOnly)}
            onChange={(event) => chooseRole(event.target.value)}
          >
            {Object.entries(ROLE_LABELS).map(([role, label], rank) =>
              linkAccess.signedIn && role === "editor" ? null : (
                <option
                  key={role}
                  value={role}
                  disabled={linkAccess.narrowOnly && rank > ROLES.indexOf(currentRole)}
                >
                  {label}
                </option>
              ),
            )}
          </select>
        </>
      )}
      <p>
        {linkAccess.organization ? (
          <>
            <strong>{roleLabel(linkAccess.organization.role)}.</strong> Members of{" "}
            {linkAccess.organization.name} who sign in can open the link. They are not added to the
            people list.
          </>
        ) : linkAccess.domain ? (
          <>
            <strong>{roleLabel(linkAccess.role)}.</strong> People who sign in with a verified{" "}
            {linkAccess.domain} email can open the link. They are not added to the people list.
          </>
        ) : linkAccess.signedIn ? (
          <>
            <strong>{roleLabel(linkAccess.role)}.</strong> Anyone who signs in can open the link and
            read the comments. They are not added to the people list.
          </>
        ) : (
          `Only you and invited people can open this ${resource}${
            inherited ? ", plus people with the inherited access listed below" : ""
          }.`
        )}
      </p>
      {linkAccess.expired ? (
        <Notice variant="card" tone="warning" role="note" className="page-domain-sharing-note">
          <p>
            {linkAccess.expired.kind === "domain"
              ? "Your company email verification expired. Sign in again with the same account to enable company sharing."
              : `Your membership in ${linkAccess.expired.name} needs confirming. Sign in again with the same account to change this sharing.`}
          </p>
          {linkAccess.unverified && (
            <p>
              {linkAccess.organization
                ? `Members of ${linkAccess.organization.name} can still open this ${resource}.`
                : `People at ${linkAccess.domain} can still open this ${resource}.`}{" "}
              {linkAccess.narrowOnly
                ? "You can lower their role, or choose Restricted to stop sharing with them."
                : "Choose Restricted to stop sharing with them."}
            </p>
          )}
          <div className="page-domain-sharing-actions">
            {/* The same sign-in the session uses; a separate tab keeps
                this one open and its edits running. */}
            <a href="/api/auth/login" target="_blank" rel="noopener noreferrer">
              Sign in again
            </a>
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={refreshing || busy}
              onClick={onRefresh}
            >
              Refresh sharing settings
            </Button>
          </div>
        </Notice>
      ) : (
        linkAccess.unverified &&
        (linkAccess.organization ? (
          <Notice variant="card" tone="warning" role="note" className="page-domain-sharing-note">
            <p>
              You are not a member of {linkAccess.organization.name} now. Its members can still open
              this {resource}. Choose Restricted to stop sharing with them; sharing again needs
              membership in {linkAccess.organization.name}.
            </p>
          </Notice>
        ) : (
          <Notice variant="card" tone="warning" role="note" className="page-domain-sharing-note">
            <p>
              You are not signed in with a verified {linkAccess.domain} email. People at{" "}
              {linkAccess.domain} can still open this {resource}. You can lower their role, or
              choose Restricted to stop sharing with them; a higher role or sharing again needs a
              verified {linkAccess.domain} email.
            </p>
          </Notice>
        ))
      )}
    </section>
  );
}
