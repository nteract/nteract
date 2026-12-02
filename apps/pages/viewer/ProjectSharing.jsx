// @ts-check
import { useEffect, useEffectEvent, useId, useReducer, useRef, useState } from "react";
import { defer } from "rxjs";
import { Share2 } from "lucide-react";
import { SharingPanel, nativePrimitives } from "@nteract/sharing-panel";
import { projectPath } from "../shared/routes.mjs";
import { ROLE_LABELS } from "./sharing-roles.mjs";
import {
  directMemberLabel,
  emailInvitationNote,
  linkAccessProjection,
} from "./sharing-projection.mjs";
import { LinkAccess } from "./LinkAccess.jsx";
import { MemberPicker } from "./MemberPicker.jsx";
import "./sharing-panel.css";

/**
 * @typedef {import("@nteract/sharing-panel").SharingAccessRow} SharingAccessRow
 * @typedef {import("@nteract/sharing-panel").SharingInviteScope} SharingInviteScope
 * @typedef {import("@nteract/sharing-panel").SharingPrimitives} SharingPrimitives
 * @typedef {SharingAccessRow & { principal?: string }} ProjectAccessRow
 * @typedef {{
 *   role: string;
 *   displayName?: string | null;
 *   email?: string | null;
 * }} ProjectAccessMember
 * @typedef {{
 *   id: string;
 *   email: string;
 *   role: string;
 *   expiresAt: number;
 * }} ProjectAccessInvite
 * @typedef {{
 *   revision: number;
 *   members?: Record<string, ProjectAccessMember>;
 *   invites?: readonly ProjectAccessInvite[];
 *   memberSearch?: boolean;
 *   emailInvitationsClaimable?: boolean;
 *   organizationOptions?: { id: string; name: string }[];
 *   organizationProof?: Record<string, unknown> | null;
 *   organizationAccess?: { id: string; name: string; role: string } | null;
 *   organizationAccessOwnerVerified?: boolean;
 *   domainOptions?: readonly unknown[];
 *   domainProof?: Record<string, unknown> | null;
 *   domainView?: { domain?: unknown; role?: unknown } | null;
 *   domainViewOwnerVerified?: boolean;
 * }} ProjectAccessValue
 * @typedef {{
 *   action: string;
 *   expected_revision: number;
 *   nonce: string;
 *   email?: string;
 *   role?: string | null;
 *   principal?: string;
 *   invite_id?: string;
 *   organization_id?: string | null;
 *   member_id?: string;
 *   domain?: string | null;
 * }} ProjectSharingRequest
 * @typedef {
 *   | { name: "idle"; value: null }
 *   | { name: "loading"; value: null }
 *   | { name: "saving"; value: ProjectAccessValue; request: ProjectSharingRequest }
 *   | { name: "ready"; value: ProjectAccessValue; message: string }
 *   | { name: "failed"; value: null; error: string }
 * } ProjectSharingState
 * @typedef {
 *   | { type: "load" }
 *   | { type: "save"; request: ProjectSharingRequest }
 *   | { type: "loaded"; value: ProjectAccessValue }
 *   | { type: "failed"; error: string }
 * } ProjectSharingEvent
 * @typedef {{
 *   project_id: string;
 *   role: string;
 * }} ProjectSharingProject
 * @typedef {{
 *   identity?: { principal?: string; displayName?: string | null; email?: string | null } | null;
 *   authRequired?: boolean;
 * }} ProjectSharingSession
 * @typedef {(operation: string, args: Record<string, unknown>) => Promise<ProjectAccessValue>} ProjectSharingTool
 * @typedef {{
 *   project: ProjectSharingProject;
 *   session?: ProjectSharingSession | null;
 *   tool: ProjectSharingTool;
 *   open: boolean;
 *   onOpenChange: (open: boolean) => void;
 *   trigger?: boolean;
 *   returnFocus?: import("react").RefObject<HTMLElement | null> | null;
 *   panelRef?: import("react").RefObject<HTMLElement | null> | null;
 *   triggerRef?: import("react").RefObject<HTMLButtonElement | null> | null;
 * }} ProjectSharingProps
 */

/** @type {Record<string, string>} */
const ROLE_MAP = ROLE_LABELS;

/**
 * @param {ProjectSharingState} state
 * @param {ProjectSharingEvent} event
 * @returns {ProjectSharingState}
 */
export function projectSharingTransition(state, event) {
  if (event.type === "load" && state.name !== "loading" && state.name !== "saving")
    return { name: "loading", value: null };
  if (event.type === "save" && state.name === "ready")
    return { name: "saving", value: state.value, request: event.request };
  if (event.type === "loaded" && (state.name === "loading" || state.name === "saving"))
    return {
      name: "ready",
      value: event.value,
      message: state.name === "saving" ? "Project access updated." : "",
    };
  if (event.type === "failed" && (state.name === "loading" || state.name === "saving"))
    return { name: "failed", value: null, error: event.error };
  return state;
}

const ROLE_OPTIONS = Object.entries(ROLE_LABELS).map(([value, label]) => ({ value, label }));
/** @type {SharingPrimitives} */
const primitives = {
  ...nativePrimitives,
  ScopeSelect: ({ id, value, onValueChange }) => (
    <select
      id={id}
      value={value}
      onChange={(event) => {
        const next = /** @type {SharingInviteScope} */ (
          /** @type {unknown} */ (event.target.value)
        );
        onValueChange(next);
      }}
    >
      {ROLE_OPTIONS.map(({ value: optionValue, label }) => (
        <option key={optionValue} value={optionValue}>
          {label}
        </option>
      ))}
    </select>
  ),
};

/**
 * @param {Partial<ProjectAccessRow> & { id: string; kind: ProjectAccessRow["kind"]; label: string; badge: string }} value
 * @returns {ProjectAccessRow}
 */
const row = (value) => ({
  detail: "",
  title: value.label,
  stateLabel: null,
  stateTone: null,
  removable: false,
  ...value,
});

/**
 * Rows for the shared panel. The owner row comes from the signed-in identity:
 * only the owner reads the ACL, so the viewer is the owner. Members carry
 * `role` so the panel renders their role picker; invites are revoke-only.
 * @param {ProjectAccessValue | null | undefined} value
 * @param {ProjectSharingSession["identity"]} identity
 * @param {number} [now]
 * @returns {ProjectAccessRow[]}
 */
export function projectAccessRows(value, identity, now = Date.now()) {
  if (!value) return [];
  /** @type {ProjectAccessRow[]} */
  const rows = [
    row({
      id: "owner",
      kind: "acl",
      label: identity?.displayName || "You",
      detail: identity?.email || "",
      badge: "Owner",
    }),
  ];
  for (const [principal, member] of Object.entries(value.members ?? {})) {
    if (!Object.hasOwn(ROLE_LABELS, member.role)) continue;
    rows.push(
      row({
        id: principal,
        kind: "acl",
        principal,
        ...directMemberLabel(principal, member),
        badge: ROLE_MAP[member.role],
        role: member.role,
        removable: true,
      }),
    );
  }
  for (const invite of value.invites ?? []) {
    const expired = invite.expiresAt <= now;
    rows.push(
      row({
        id: invite.id,
        kind: "invite",
        label: invite.email,
        detail: expired ? "Invite expired" : "Waiting for them to open the Project",
        badge: ROLE_MAP[invite.role] || "Access unavailable",
        stateLabel: expired ? "Expired" : "Pending",
        stateTone: expired ? null : "pending",
        removable: true,
      }),
    );
  }
  return rows;
}

/**
 * @param {ProjectSharingProject} project
 * @param {boolean} owner
 * @returns {string}
 */
function description(project, owner) {
  if (owner) return "Members can open every Page in this Project.";
  if (project.role === "unknown") return "Loading Project access…";
  const role = ROLE_MAP[project.role];
  return `${role ? `${role}.` : "Project access unavailable."} Only the Project owner can manage members.`;
}

/** Project ACLs are separate from a Page's direct grants. No email lookup.
 * @param {ProjectSharingProps} props
 */
export function ProjectSharing({
  project,
  session,
  tool,
  open,
  onOpenChange,
  trigger = true,
  returnFocus,
  panelRef,
  triggerRef,
}) {
  /** @type {ProjectSharingState} */
  const initialState = { name: "idle", value: null };
  const [state, dispatch] = useReducer(projectSharingTransition, initialState);
  const [email, setEmail] = useState("");
  const [role, setRole] = useState("viewer");
  const [copyStatus, setCopyStatus] = useState("");
  const dialogId = useId();
  /** @type {import("react").RefObject<HTMLElement | null>} */
  const panel = useRef(null);
  /** @type {import("react").RefObject<HTMLDivElement | null>} */
  const root = useRef(null);
  /** @type {import("react").RefObject<HTMLButtonElement | null>} */
  const button = useRef(null);
  const owner = project.role === "owner" && !session?.authRequired;
  useEffect(() => {
    if (open && owner) dispatch({ type: "load" });
    if (open) panel.current?.focus();
  }, [open, owner]);
  useEffect(() => {
    if (!owner || (state.name !== "loading" && state.name !== "saving")) return;
    const request = state.name === "saving" ? state.request : undefined;
    const subscription = defer(() =>
      tool(state.name === "loading" ? "get_project_access" : "manage_project_access", {
        project_id: project.project_id,
        ...request,
      }),
    ).subscribe({
      next: (value) => {
        if (request?.action === "invite") setEmail("");
        dispatch({ type: "loaded", value });
      },
      error: (error) => {
        const message = error instanceof Error ? error.message : String(error ?? "");
        dispatch({ type: "failed", error: message });
      },
    });
    return () => subscription.unsubscribe();
  }, [state, owner, project.project_id, tool]);
  const dismiss = useEffectEvent(() => onOpenChange(false));
  const escape = useEffectEvent(() => close());
  useEffect(() => {
    if (!open) return;
    /** @param {Event} event */
    const outside = (event) => {
      const target = /** @type {Node | null} */ (event.target);
      if (!root.current?.contains(target)) dismiss();
    };
    // Document-level: a button that disables mid-save drops focus to <body>,
    // and Escape must still close the panel.
    /** @param {KeyboardEvent} event */
    const key = (event) => {
      if (event.key === "Escape") escape();
    };
    document.addEventListener("pointerdown", outside);
    document.addEventListener("focusin", outside);
    document.addEventListener("keydown", key);
    return () => {
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("focusin", outside);
      document.removeEventListener("keydown", key);
    };
  }, [open]);
  // The member picker's pending grant: resolved true when the save it
  // started is applied, false when it fails.
  /** @type {import("react").RefObject<((applied: boolean) => void) | null>} */
  const picking = useRef(null);
  useEffect(() => {
    if (!picking.current || (state.name !== "ready" && state.name !== "failed")) return;
    picking.current(state.name === "ready");
    picking.current = null;
  }, [state.name]);
  /**
   * @param {{ organization_id: string; member_id: string; role: string }} change
   * @returns {Promise<boolean>}
   */
  const pick = (change) =>
    new Promise((resolve) => {
      if (state.name !== "ready") return resolve(false);
      picking.current = resolve;
      save({ action: "grant_organization_member", ...change });
    });
  /** @param {Omit<ProjectSharingRequest, "expected_revision" | "nonce">} change */
  const save = (change) => {
    if (!state.value) return;
    setCopyStatus("");
    dispatch({
      type: "save",
      request: {
        ...change,
        expected_revision: state.value.revision,
        nonce: crypto.randomUUID(),
      },
    });
  };
  const close = () => {
    onOpenChange(false);
    (trigger ? button : returnFocus)?.current?.focus();
  };
  const copyLink = async () => {
    try {
      await navigator.clipboard.writeText(
        new URL(projectPath(project.project_id), location.origin).href,
      );
      setCopyStatus("Project link copied.");
    } catch {
      setCopyStatus("Could not copy the Project link.");
    }
  };
  const request = state.name === "saving" ? state.request : null;
  // Non-null for every save: the panel disables each row's role menu while
  // this is set. A save that names no principal or invitation (link access,
  // an organization grant) reads as its action.
  const busyAction = request
    ? request.action === "invite"
      ? "invite"
      : (request.principal ?? request.invite_id ?? request.action)
    : null;
  const failed = state.name === "failed";
  // Only the owner reads the Project's access, so a loaded value is the
  // owner's: its organization choices are theirs to manage.
  const linkAccess =
    owner && state.value
      ? linkAccessProjection({ ...state.value, access: { canManageAccess: true } })
      : null;
  const stateMessage = state.name === "ready" ? state.message : "";
  const message =
    (failed && state.error) ||
    copyStatus ||
    stateMessage ||
    (state.name === "saving" ? "Updating Project access…" : "");
  const inviteScope = /** @type {SharingInviteScope} */ (/** @type {unknown} */ (role));
  const organizations = state.value?.organizationOptions ?? [];
  return (
    <div className="page-sharing" ref={root}>
      {trigger && (
        <button
          ref={(node) => {
            button.current = node;
            if (triggerRef) triggerRef.current = node;
          }}
          type="button"
          className="subtle-button"
          aria-haspopup="dialog"
          aria-controls={dialogId}
          aria-expanded={open}
          onClick={() => onOpenChange(!open)}
        >
          <Share2 size={17} aria-hidden="true" />
          <span>Share</span>
        </button>
      )}
      {open && (
        <section
          className="page-sharing-popover project-sharing-panel"
          role="dialog"
          aria-label="Share Project"
          id={dialogId}
          tabIndex={-1}
          ref={(node) => {
            panel.current = node;
            if (panelRef) panelRef.current = node;
          }}
        >
          <SharingPanel
            resourceLabel="Project"
            title="Share Project"
            description={description(project, owner)}
            sections={{
              publicAccess: false,
              invites: owner && !failed,
              accessRequests: false,
              runtimeAccess: false,
            }}
            emptyAccessMessage={
              failed
                ? "Members could not be loaded."
                : owner
                  ? "Only you have access."
                  : "Members are visible to the Project owner."
            }
            accessProjection={{
              accessRows: owner ? projectAccessRows(state.value, session?.identity) : [],
              accessSummary: null,
              accessRequestRows: [],
              accessRequestSummary: null,
              runtimeAccessRows: [],
              runtimeAccessSummary: null,
            }}
            busyAction={busyAction}
            copyLinkLabel="Copy Project link"
            compactCopyLinkLabel="Copy link"
            onCopyLink={copyLink}
            formError={null}
            message={message || null}
            messageKind={failed ? "error" : "info"}
            inviteEmail={email}
            onInviteEmailChange={setEmail}
            inviteScope={inviteScope}
            onInviteScopeChange={setRole}
            inviteReady={state.name === "ready" && !!email.trim()}
            onSubmitInvite={(event) => {
              event.preventDefault();
              if (email.trim() && event.currentTarget.checkValidity())
                save({ action: "invite", email: email.trim(), role });
            }}
            onRemoveAccessRow={(accessRow) =>
              save(
                accessRow.kind === "invite"
                  ? { action: "revoke_invite", invite_id: accessRow.id }
                  : { action: "set_role", principal: accessRow.principal, role: null },
              )
            }
            roleOptions={ROLE_OPTIONS}
            onChangeAccessRowRole={(accessRow, nextRole) =>
              save({ action: "set_role", principal: accessRow.principal, role: nextRole })
            }
            onResolveAccessRequest={() => {}}
            onTogglePublicAccess={() => {}}
            publicBusy={false}
            publicEnabled={false}
            showInitialAccessLoading={
              project.role === "unknown" || (owner && ["idle", "loading"].includes(state.name))
            }
            primitives={primitives}
            concealEmails
          />
          {owner && !failed && state.value?.memberSearch && organizations.length > 0 && (
            <MemberPicker
              organizations={organizations}
              preferred={state.value.organizationAccess?.id}
              busy={state.name !== "ready"}
              onGrant={pick}
            />
          )}
          {linkAccess && !failed && (
            <LinkAccess
              linkAccess={linkAccess}
              resource="Project"
              busy={state.name !== "ready"}
              refreshing={state.name === "loading"}
              onChange={save}
              onRefresh={() => dispatch({ type: "load" })}
            />
          )}
          {failed && (
            <button
              type="button"
              className="subtle-button page-sharing-retry"
              onClick={() => dispatch({ type: "load" })}
            >
              Reload members
            </button>
          )}
          {owner && !failed && (
            <p className="page-sharing-note">
              {emailInvitationNote(state.value) ??
                "No email is sent. Share the Project link yourself; access stays pending until they open it signed in with that verified email."}{" "}
              Changes reach open Pages within 15 seconds.
            </p>
          )}
        </section>
      )}
    </div>
  );
}
