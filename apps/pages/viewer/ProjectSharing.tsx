import { exceptionMessage } from "./error-message.ts";
import { useContext, useEffect, useEffectEvent, useId, useReducer, useRef, useState } from "react";
import { defer } from "rxjs";
import { Share2 } from "lucide-react";
import { SharingPanel, nativePrimitives } from "@nteract/sharing-panel";
import { copyLinkPath } from "../shared/routes.ts";
import { sessionTitle, type TitleSessionLike } from "./address-slug.ts";
import { ROLE_LABELS } from "./sharing-roles.ts";
import {
  type DirectMemberNameEntry,
  directMemberLabel,
  duplicateDirectMemberNames,
  emailInvitationNote,
  linkAccessProjection,
} from "./sharing-projection.ts";
import { LinkAccess } from "./LinkAccess.tsx";
import { MemberPicker } from "./MemberPicker.tsx";
import { ViewerProfile } from "./ProfilePicture.tsx";
import { FigurePreviewAction, PreviewEntry } from "./PreviewEntry.tsx";
import { PublishedPreview } from "./PublishedPreview.tsx";
import "./sharing-panel.css";

export type SharingAccessRow = import("@nteract/sharing-panel").SharingAccessRow;
export type SharingInviteScope = keyof typeof ROLE_LABELS;
export type SharingPrimitives =
  import("@nteract/sharing-panel").SharingPrimitives<SharingInviteScope>;
export type ProjectAccessRow = SharingAccessRow & { principal?: string };
export type ProjectAccessMember = {
  role: string;
  displayName?: string | null;
  email?: string | null;
  imageUrl?: string | null;
};
export type ProjectAccessInvite = {
  id: string;
  email: string;
  role: string;
  expiresAt: number;
};
export type ProjectAccessValue = {
  revision: number;
  owner?: { principal?: string; imageUrl?: string | null };
  members?: Record<string, ProjectAccessMember>;
  invites?: readonly ProjectAccessInvite[];
  memberSearch?: boolean;
  emailInvitationsClaimable?: boolean;
  organizationOptions?: { id: string; name: string }[];
  organizationProof?: Record<string, unknown> | null;
  organizationAccess?: { id: string; name: string; role: string } | null;
  organizationAccessOwnerVerified?: boolean;
  domainOptions?: readonly unknown[];
  domainProof?: Record<string, unknown> | null;
  domainView?: { domain?: unknown; role?: unknown } | null;
  domainViewOwnerVerified?: boolean;
};
export type ProjectSharingRequest = {
  action: string;
  expected_revision: number;
  nonce: string;
  email?: string;
  role?: string | null;
  principal?: string;
  invite_id?: string;
  organization_id?: string | null;
  member_id?: string;
  domain?: string | null;
};
export type ProjectSharingState =
  | { name: "idle"; value: null }
  | { name: "loading"; value: null }
  | { name: "saving"; value: ProjectAccessValue; request: ProjectSharingRequest }
  | { name: "ready"; value: ProjectAccessValue; message: string }
  | { name: "failed"; value: null; error: string };
export type ProjectSharingEvent =
  | { type: "load" }
  | { type: "save"; request: ProjectSharingRequest }
  | { type: "loaded"; value: ProjectAccessValue }
  | { type: "failed"; error: string };
export type ProjectSharingProject = {
  project_id: string;
  role: string;
  title?: string | null;
};
export type ProjectSharingSession = {
  pageId?: string | null;
  canManageAccess?: boolean;
  previewScreen?: (signal: AbortSignal) => Promise<Blob>;
  snapshot?: () => { title?: string } | null | undefined;
  identity?: {
    principal?: string;
    displayName?: string | null;
    email?: string | null;
    picture?: string | null;
  } | null;
  authRequired?: boolean;
};
export type ProjectSharingTool = (
  operation: "get_project_access" | "manage_project_access",
  args: Record<string, unknown>,
) => Promise<ProjectAccessValue>;
export type ProjectSharingProps = {
  project: ProjectSharingProject;
  session?: ProjectSharingSession | null;
  tool: ProjectSharingTool;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  trigger?: boolean;
  returnFocus?: import("react").RefObject<HTMLElement | null> | null;
  panelRef?: import("react").RefObject<HTMLElement | null> | null;
  triggerRef?: import("react").RefObject<HTMLButtonElement | null> | null;
};

const ROLE_MAP: Record<string, string> = ROLE_LABELS;

export function projectSharingTransition(
  state: ProjectSharingState,
  event: ProjectSharingEvent,
): ProjectSharingState {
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

const primitives: SharingPrimitives = {
  ...nativePrimitives,
  ScopeSelect: ({ id, value, onValueChange }) => (
    <select
      id={id}
      value={value}
      onChange={(event) => {
        const next = event.target.value as SharingInviteScope;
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

const row = (
  value: Partial<ProjectAccessRow> & {
    id: string;
    kind: ProjectAccessRow["kind"];
    label: string;
    badge: string;
  },
): ProjectAccessRow => ({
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
 */
export function projectAccessRows(
  value: ProjectAccessValue | null | undefined,
  identity: ProjectSharingSession["identity"],
  now: number = Date.now(),
): ProjectAccessRow[] {
  if (!value) return [];

  const members = Object.entries(value.members ?? {}).filter(([, member]) =>
    Object.hasOwn(ROLE_LABELS, member.role),
  );
  const nameEntries: DirectMemberNameEntry[] = identity ? [identity] : [];
  for (const [principal, { displayName }] of members) {
    if (displayName) nameEntries.push({ principal, displayName });
  }
  const duplicateNames = duplicateDirectMemberNames(nameEntries);

  const rows: ProjectAccessRow[] = [
    row({
      id: "owner",
      kind: "acl",
      imageUrl: value.owner?.imageUrl ?? identity?.picture ?? null,
      label: identity?.displayName || "You",
      detail: identity?.email || "",
      badge: "Owner",
    }),
  ];
  for (const [principal, member] of members) {
    rows.push(
      row({
        id: principal,
        kind: "acl",
        imageUrl: member.imageUrl ?? null,
        principal,
        ...directMemberLabel(principal, member, { duplicateNames }),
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

function description(project: ProjectSharingProject, owner: boolean): string {
  if (owner) return "Members can open every Page in this Project.";
  if (project.role === "unknown") return "Loading Project access…";
  const role = ROLE_MAP[project.role];
  return `${role ? `${role}.` : "Project access unavailable."} Only the Project owner can manage members.`;
}

/**
 * Project ACLs are separate from a Page's direct grants. No email lookup.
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
}: ProjectSharingProps) {
  const initialState: ProjectSharingState = { name: "idle", value: null };
  const [state, dispatch] = useReducer(projectSharingTransition, initialState);
  const [email, setEmail] = useState("");
  const [role, setRole] = useState<SharingInviteScope>("viewer");
  const [copyStatus, setCopyStatus] = useState("");
  const [previewOpen, setPreviewOpen] = useState(false);
  const dialogId = useId();

  const panel: import("react").RefObject<HTMLElement | null> = useRef(null);

  const root: import("react").RefObject<HTMLDivElement | null> = useRef(null);

  const button: import("react").RefObject<HTMLButtonElement | null> = useRef(null);
  const owner = project.role === "owner" && !session?.authRequired;
  useEffect(() => {
    setPreviewOpen(false);
  }, [project.project_id]);
  useEffect(() => {
    if (!open) setPreviewOpen(false);
  }, [open]);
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
        const message = exceptionMessage(error ?? "");
        dispatch({ type: "failed", error: message });
      },
    });
    return () => subscription.unsubscribe();
  }, [state, owner, project.project_id, tool]);
  const dismiss = useEffectEvent(() => onOpenChange(false));
  const escape = useEffectEvent(() => close());
  useEffect(() => {
    if (!open) return;

    const outside = (event: Event) => {
      const target = event.target as Node | null;
      if (
        !root.current?.contains(target) &&
        !root.current?.querySelector(".published-preview[open]")
      )
        dismiss();
    };
    // Document-level: a button that disables mid-save drops focus to <body>,
    // and Escape must still close the panel.

    const key = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !root.current?.querySelector(".published-preview[open]"))
        escape();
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

  const picking: import("react").RefObject<((applied: boolean) => void) | null> = useRef(null);
  useEffect(() => {
    if (!picking.current || (state.name !== "ready" && state.name !== "failed")) return;
    picking.current(state.name === "ready");
    picking.current = null;
  }, [state.name]);

  const pick = (change: {
    organization_id: string;
    member_id: string;
    role: string;
  }): Promise<boolean> =>
    new Promise((resolve) => {
      if (state.name !== "ready") return resolve(false);
      picking.current = resolve;
      save({ action: "grant_organization_member", ...change });
    });

  const save = (change: Omit<ProjectSharingRequest, "expected_revision" | "nonce">) => {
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
      const title =
        sessionTitle(session as TitleSessionLike | null | undefined) ?? project.title ?? null;
      await navigator.clipboard.writeText(
        new URL(copyLinkPath(project.project_id, location.href, title), location.origin).href,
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
  const previewPageId = owner && !failed && session?.pageId ? session.pageId : null;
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
  const organizations = state.value?.organizationOptions ?? [];
  const viewer = useContext(ViewerProfile);
  const ownerIdentity =
    session?.identity || viewer?.picture
      ? {
          ...session?.identity,
          picture: session?.identity?.picture ?? viewer?.picture ?? null,
        }
      : session?.identity;
  return (
    <div className="page-sharing" ref={root}>
      {!open && previewPageId && session?.canManageAccess && (
        <FigurePreviewAction
          key={previewPageId}
          session={{
            pageId: previewPageId,
            snapshot: () => session.snapshot?.(),
            previewScreen: session.previewScreen,
          }}
          projectId={project.project_id}
        />
      )}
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
          {previewPageId && previewOpen ? (
            <PublishedPreview
              session={{
                pageId: previewPageId,
                snapshot: () => session?.snapshot?.(),
                previewScreen: session?.previewScreen,
              }}
              projectId={project.project_id}
              onBack={() => setPreviewOpen(false)}
            />
          ) : (
            <>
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
                  accessRows: owner ? projectAccessRows(state.value, ownerIdentity) : [],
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
                inviteScope={role}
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
              {previewPageId && (
                <PreviewEntry
                  pageId={previewPageId}
                  projectId={project.project_id}
                  onClick={() => setPreviewOpen(true)}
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
            </>
          )}
        </section>
      )}
    </div>
  );
}
