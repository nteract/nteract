import { normalizeInviteEmail } from "@nteract/identity";
import { ChevronRight, Mail, Search, X } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import {
  MemberIdentity,
  memberSearchStatus,
  useMemberSearch,
  type MemberResult,
  type OrganizationOption,
  type ShareRole,
} from "./MemberPicker.tsx";
import { exactLookupEmail, MAX_MEMBER_QUERY } from "./member-search.ts";
import { ROLE_LABELS } from "./sharing-roles.ts";

type Recipient =
  | { action: "invite"; email: string }
  | { action: "grant_organization_member"; organization_id: string; member_id: string };

type Draft =
  | { kind: "typing"; query: string }
  | { kind: "selected"; organization: string; member: MemberResult };

const empty: Draft = { kind: "typing", query: "" };

// Complete addresses can look up a direct colleague in the active organization
// (returning only `{ id, name, image_url }`); unmatched addresses fall back to
// a pending invitation only on submit.
function address(query: string) {
  if (!query.includes("@")) return null;
  try {
    return normalizeInviteEmail(query);
  } catch {
    return null;
  }
}

export function AddPerson({
  organizations,
  preferred,
  emailAllowed,
  hasLinkAccess,
  ready,
  busy,
  onAdd,
}: {
  organizations: readonly OrganizationOption[];
  preferred?: string | undefined;
  emailAllowed: boolean;
  hasLinkAccess: boolean;
  ready: boolean;
  busy: string | null;
  onAdd: (change: Recipient & { role: ShareRole }) => Promise<boolean>;
}) {
  const id = useId();
  const { picker, state } = useMemberSearch();
  const [scope, setScope] = useState<string>();
  const [draft, setDraft] = useState<Draft>(empty);
  const [role, setRole] = useState<ShareRole>("viewer");
  const input = useRef<HTMLInputElement>(null);
  const select = useRef<HTMLSelectElement>(null);
  const organization =
    state.name === "unavailable"
      ? undefined
      : (organizations.find((o) => o.id === (scope ?? preferred)) ?? organizations[0]);
  const orgId = organization?.id;
  const query = draft.kind === "typing" ? draft.query : "";
  const selected = draft.kind === "selected" && draft.organization === orgId ? draft.member : null;
  const enteringEmail = query.includes("@");
  const lookupEmail = enteringEmail ? exactLookupEmail(query) : null;
  const email = enteringEmail && emailAllowed ? address(query) : null;
  const recipient: Recipient | null =
    selected && orgId
      ? { action: "grant_organization_member", organization_id: orgId, member_id: selected.id }
      : email
        ? { action: "invite", email }
        : null;
  const searching = !!organization && !selected && (!enteringEmail || lookupEmail !== null);
  const searchQuery = lookupEmail ?? query;
  const current =
    searching &&
    state.name !== "unavailable" &&
    state.organizationId === orgId &&
    state.query === searchQuery.trim();
  const members = current && state.name === "results" ? state.members : [];
  const status = !ready
    ? ""
    : enteringEmail && !emailAllowed
      ? !organization
        ? "This site can’t add people by email. Search by name instead."
        : lookupEmail === null
          ? "Enter a colleague’s complete email address, or search by name."
          : current
            ? memberSearchStatus(state, organization.name)
            : ""
      : email
        ? members.length > 0
          ? ""
          : "No email will be sent. Send them the link after you add them."
        : enteringEmail || (!organization && query)
          ? "Enter a complete email address."
          : query.trim().length > MAX_MEMBER_QUERY
            ? "Try a shorter name."
            : current
              ? memberSearchStatus(state, organization.name)
              : "";

  useEffect(() => {
    if (draft.kind === "selected" && !selected) {
      setDraft(empty);
      setRole("viewer");
    }
    if (searching && orgId) picker.type(orgId, searchQuery);
    else picker.reset();
  }, [picker, orgId, searchQuery, searching, selected, draft.kind]);
  const restoreFocus = useRef(false);
  useEffect(() => {
    if (selected) select.current?.focus();
    else if (restoreFocus.current && !busy) {
      input.current?.focus();
      restoreFocus.current = false;
    }
  }, [draft, busy, selected]);

  if (!organization && !emailAllowed)
    return (
      <p className="page-sharing-note">
        {hasLinkAccess
          ? "Open Manage access to share with a group."
          : "Adding people is unavailable on this site."}
      </p>
    );
  const disabled = !!busy;
  function clear() {
    setDraft(empty);
    setRole("viewer");
    restoreFocus.current = true;
  }
  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (!ready || busy || !recipient) return;
    if (await onAdd({ ...recipient, role })) clear();
  }
  const placeholder = !ready
    ? "Name or email"
    : !organization
      ? "Enter email address"
      : emailAllowed
        ? "Search by name or enter email"
        : "Search by name";
  return (
    <form className="member-picker add-person" onSubmit={submit} noValidate>
      <div className="add-person-label">
        <label htmlFor={id}>Add a person</label>
        {organization &&
          (!enteringEmail || lookupEmail !== null) &&
          (organizations.length > 1 ? (
            <select
              aria-label="Organization to search"
              value={orgId}
              disabled={disabled}
              onChange={(e) => {
                setScope(e.target.value);
                if (selected) clear();
              }}
            >
              {organizations.map((o) => (
                <option key={o.id} value={o.id}>
                  {o.name}
                </option>
              ))}
            </select>
          ) : (
            <span>{organization.name}</span>
          ))}
      </div>
      <div className="add-person-field">
        {selected ? (
          <MemberIdentity member={selected} />
        ) : enteringEmail || (!organization && ready) ? (
          <Mail aria-hidden="true" size={17} />
        ) : (
          <Search aria-hidden="true" size={17} />
        )}
        <input
          id={id}
          ref={input}
          hidden={!!selected}
          type={organization ? "text" : "email"}
          value={query}
          autoComplete="off"
          autoCapitalize="off"
          spellCheck={false}
          placeholder={placeholder}
          aria-describedby={id + "-status"}
          aria-controls={id + "-results"}
          disabled={disabled}
          onChange={(e) => {
            setDraft({ kind: "typing", query: e.target.value });
            if (!e.target.value.trim()) setRole("viewer");
          }}
        />
        {(query || selected) && (
          <button type="button" aria-label="Clear person" disabled={disabled} onClick={clear}>
            <X size={16} aria-hidden="true" />
          </button>
        )}
      </div>
      <p id={id + "-status"} className="member-picker-status" role="status">
        {status}
        {current && state.name === "signin" && (
          <>
            {" "}
            <a href="/api/auth/login" target="_blank" rel="noopener noreferrer">
              Sign in again
            </a>
          </>
        )}
      </p>
      <ul className="member-picker-results" id={id + "-results"} aria-label="People found">
        {orgId &&
          members.map((member) => (
            <li key={orgId + ":" + member.id}>
              <button
                type="button"
                disabled={disabled}
                onClick={() => {
                  setRole("viewer");
                  setDraft({ kind: "selected", organization: orgId, member });
                }}
              >
                <MemberIdentity member={member} />
                <ChevronRight aria-hidden="true" size={16} />
              </button>
            </li>
          ))}
      </ul>
      {(recipient || busy === "invite" || busy === "pick") && (
        <div className="member-picker-actions">
          <select
            ref={select}
            aria-label="Access"
            disabled={disabled}
            value={role}
            onChange={(e) => setRole(e.target.value as ShareRole)}
          >
            {Object.entries(ROLE_LABELS).map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>
          <button
            className="share-primary"
            type="submit"
            disabled={disabled || !ready || !recipient}
          >
            {busy === "pick" || busy === "invite" ? "Adding…" : "Add"}
          </button>
        </div>
      )}
    </form>
  );
}
