import { useEffect, useId, useMemo, useState, useSyncExternalStore } from "react";
import { ProfilePicture } from "./ProfilePicture.tsx";
import { createMemberSearch, MAX_MEMBER_QUERY } from "./member-search.ts";
import { ROLE_LABELS } from "./sharing-roles.ts";

export type ShareRole = "viewer" | "commenter" | "editor";
export type OrganizationOption = { id: string; name: string };
export type MemberResult = {
  id: string;
  name: string;
  accountId?: string | null;
  imageUrl?: string | null;
};
export type MemberSearchState = import("./member-search.ts").MemberSearchState;
export type MemberPickerProps = {
  organizations: OrganizationOption[];
  preferred?: string | null;
  busy?: boolean;
  onGrant: (grant: {
    organization_id: string;
    member_id: string;
    role: ShareRole;
  }) => Promise<boolean> | boolean;
  search?: NonNullable<Parameters<typeof createMemberSearch>[0]>["search"];
};

/**
 * Up to two initials from a name, for a person without an avatar.
 */
export function initials(name: string | null | undefined): string {
  const words = String(name ?? "")
    .trim()
    .split(/\s+/u)
    .filter(Boolean);
  const last = words.at(-1);
  const letters = words.length > 1 && last ? [words[0], last] : words.slice(0, 1);
  return letters.map((word) => [...word][0].toUpperCase()).join("");
}

/**
 * What the status line says for a search state.
 */
export function memberSearchStatus(state: MemberSearchState, organizationName: string): string {
  if (state.name === "searching") return "Searching…";
  if (state.name === "results")
    return state.members.length
      ? `${state.members.length} ${state.members.length === 1 ? "person" : "people"} found.`
      : "No matching members. Check the name they registered with and whether they’ve joined this organization.";
  if (state.name === "failed")
    return state.rateLimited
      ? "Too many searches. Wait a moment, then keep typing."
      : state.unavailable
        ? `Searching ${organizationName} isn't available right now. Keep typing to try again.`
        : "Search failed. Keep typing to try again.";
  if (state.name === "limited")
    return `Too many searches. Searching again in ${Math.ceil(state.retryAfterMs / 1000)} seconds.`;
  if (state.name === "signin")
    return `Sign in again to search ${organizationName}. Then keep typing.`;
  return "";
}

export function useMemberSearch(
  search?: MemberPickerProps["search"],
  options: { emailLookup?: boolean } = {},
) {
  const emailLookup = options.emailLookup === true;
  const picker = useMemo(
    () => createMemberSearch({ ...(search ? { search } : {}), emailLookup }),
    [search, emailLookup],
  );
  useEffect(() => {
    picker.activate();
    return () => picker.dispose();
  }, [picker]);

  const state: MemberSearchState = useSyncExternalStore((listener) => {
    const subscription = picker.state$.subscribe(listener);
    return () => subscription.unsubscribe();
  }, picker.getState);
  return { picker, state };
}

/**
 * Add people by name from one of the owner's organizations. `organizations`
 * are the owner's organizations now (`organizationOptions`); with more than
 * one, a select chooses which to search, starting at `preferred` (the
 * organization the Page or Project is shared with) when the owner belongs to
 * it. `onGrant({ organization_id,
 * member_id, role })` sends the sharing change and resolves true once it is
 * applied; the host asks the directory again before granting, so the name
 * shown here is never what is granted. `busy` disables picking while another
 * change runs. Renders nothing once the deployment turns out to have no
 * organization search, so sharing by email is what remains; a directory
 * outage only fails that search. `search` replaces the host request in tests.
 */
export function MemberPicker({
  organizations,
  preferred,
  busy,
  onGrant,
  search,
}: MemberPickerProps) {
  const id = useId();
  const { picker, state } = useMemberSearch(search);
  const [chosen, setChosen] = useState(() =>
    preferred && organizations.some(({ id: value }) => value === preferred)
      ? preferred
      : (organizations[0]?.id ?? ""),
  );
  const [query, setQuery] = useState("");
  const [granting, setGranting] = useState(null as string | null);
  const organization =
    organizations.find((candidate) => candidate.id === chosen) ?? organizations[0];
  if (!organization || state.name === "unavailable") return null;

  const type = (organizationId: string, value: string) => {
    setQuery(value);
    picker.type(organizationId, value);
  };

  async function grant(member: MemberResult, role: ShareRole) {
    if (busy || granting || !organization) return;
    setGranting(member.id);
    try {
      const done = await onGrant({
        organization_id: organization.id,
        member_id: member.id,
        role,
      });
      if (done) {
        setQuery("");
        picker.reset();
      }
    } finally {
      setGranting(null);
    }
  }

  const members: MemberResult[] = state.name === "results" ? state.members : [];
  const status = memberSearchStatus(state, organization.name);
  return (
    <section className="member-picker" aria-labelledby={`${id}-label`}>
      <label id={`${id}-label`} htmlFor={`${id}-query`}>
        Add people from your organization
      </label>
      {organizations.length > 1 && (
        <select
          aria-label="Organization to search"
          value={organization.id}
          onChange={(event) => {
            setChosen(event.target.value);
            type(event.target.value, query);
          }}
        >
          {organizations.map(({ id: value, name }) => (
            <option key={value} value={value}>
              {name}
            </option>
          ))}
        </select>
      )}
      <div className="member-picker-row">
        <input
          id={`${id}-query`}
          type="search"
          value={query}
          maxLength={MAX_MEMBER_QUERY}
          autoComplete="off"
          spellCheck={false}
          placeholder={`Search ${organization.name} by name`}
          aria-describedby={`${id}-status`}
          aria-controls={`${id}-results`}
          onChange={(event) => type(organization.id, event.target.value)}
        />
      </div>
      <p id={`${id}-status`} className="member-picker-status" role="status" aria-live="polite">
        {status}
        {state.name === "signin" && (
          <>
            {" "}
            <a href="/api/auth/login" target="_blank" rel="noopener noreferrer">
              Sign in again
            </a>
          </>
        )}
      </p>
      <ul id={`${id}-results`} className="member-picker-results" aria-label="People found">
        {members.map((member) => (
          <MemberResultRow
            key={organization.id + ":" + member.id}
            member={member}
            disabled={!!busy || !!granting}
            granting={granting === member.id}
            onGrant={grant}
          />
        ))}
      </ul>
    </section>
  );
}

/** Each result owns its draft role; selecting one never changes another person's access. */
function MemberResultRow({
  member,
  disabled,
  granting,
  onGrant,
}: {
  member: MemberResult;
  disabled: boolean;
  granting: boolean;
  onGrant: (member: MemberResult, role: ShareRole) => Promise<void>;
}) {
  const [role, setRole] = useState<ShareRole>("viewer");
  const name = member.name + (member.accountId ? `, account ${member.accountId}` : "");
  return (
    <li>
      <MemberIdentity member={member} />
      <div className="member-picker-actions">
        <select
          aria-label={`Access for ${name}`}
          value={role}
          disabled={disabled}
          onChange={(event) => {
            const next = event.target.value;
            if (next === "viewer" || next === "commenter" || next === "editor") setRole(next);
          }}
        >
          {Object.entries(ROLE_LABELS).map(([value, label]) => (
            <option key={value} value={value}>
              {label}
            </option>
          ))}
        </select>
        <button
          type="button"
          disabled={disabled}
          aria-label={`Add ${name}, ${ROLE_LABELS[role]}`}
          onClick={() => void onGrant(member, role)}
        >
          {granting ? "Adding…" : "Add"}
        </button>
      </div>
    </li>
  );
}

export function MemberIdentity({ member }: { member: MemberResult }) {
  return (
    <>
      <ProfilePicture
        imageUrl={member.imageUrl}
        className="member-picker-avatar"
        fallback={
          <span className="member-picker-avatar member-picker-initials" aria-hidden="true">
            {initials(member.name)}
          </span>
        }
      />
      <span className="member-picker-name">
        {member.name}
        {member.accountId && (
          <small className="member-picker-account">Account {member.accountId}</small>
        )}
      </span>
    </>
  );
}
