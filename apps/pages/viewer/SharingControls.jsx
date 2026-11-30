import React, { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { ChevronRight, Copy, Image, Share2 } from "lucide-react";
import { SharingPanel, nativePrimitives } from "../../../src/components/sharing/SharingPanel.tsx";

/** Grantable Page roles and their labels, weakest first. */
import { ROLE_LABELS } from "./sharing-roles.mjs";
export { ROLE_LABELS } from "./sharing-roles.mjs";
const roleLabel = (role) => ROLE_LABELS[role] ?? ROLE_LABELS.viewer;
// Pages adds Can comment to the shared panel's invite roles.
const primitives = {
  ...nativePrimitives,
  ScopeSelect: ({ id, value, onValueChange }) => (
    <select id={id} value={value} onChange={(event) => onValueChange(event.target.value)}>
      {Object.entries(ROLE_LABELS).map(([role, label]) => (
        <option key={role} value={role}>
          {label}
        </option>
      ))}
    </select>
  ),
};
import "./sharing-panel.css";
import { createSharingAccess, sharingAvailable, SHARING_FRESH_MS } from "./sharing-access.mjs";
import {
  directMemberLabel,
  directMemberName,
  emailInvitationNote,
  linkAccessProjection,
} from "./sharing-projection.mjs";
import { LinkAccess } from "./LinkAccess.jsx";
import { MemberPicker } from "./MemberPicker.jsx";
import { pageMarkdown } from "../model/markdown-export.mjs";
import { copyLinkPath, readPageRoute } from "../shared/routes.mjs";
import { sessionTitle } from "./address-slug.mjs";

import { PublishedPreview } from "./PublishedPreview.jsx";

function projection(value, manage) {
  const rows = [];
  const row = (value) => ({
    detail: "",
    title: value.label,
    stateLabel: null,
    stateTone: null,
    ...value,
  });
  if (value?.owner)
    rows.push(
      row({
        id: "owner",
        kind: "acl",
        label: value.owner.displayName || "Owner",
        badge: "Owner",
        removable: false,
      }),
    );
  for (const member of value?.members ?? [])
    rows.push(
      row({
        id: member.principal,
        kind: "acl",
        principal: member.principal,
        ...directMemberLabel(member.principal, member),
        editableLabel: !member.email && !directMemberName(member.principal, member),
        ownerLabel: member.ownerLabel ?? "",
        badge: roleLabel(member.role),
        removable: manage,
      }),
    );
  for (const invite of value?.invites ?? [])
    rows.push(
      row({
        id: invite.id,
        kind: "invite",
        label: invite.email,
        badge: roleLabel(invite.role),
        stateLabel: "Pending",
        stateTone: "pending",
        removable: manage,
      }),
    );
  return {
    accessRows: rows,
    accessSummary: null,
    accessRequestRows: [],
    accessRequestSummary: null,
    runtimeAccessRows: [],
    runtimeAccessSummary: null,
  };
}
function MemberLabelEditor({ row, busy, save }) {
  const [draft, setDraft] = useState(null);
  const account = row.actionLabel || row.label;
  if (draft === null)
    return (
      <button
        type="button"
        data-variant="ghost"
        disabled={busy}
        aria-label={`Edit name for ${account}`}
        onClick={() => setDraft(row.ownerLabel)}
      >
        {row.ownerLabel ? "Edit name" : "Add name"}
      </button>
    );
  return (
    <form
      onSubmit={async (event) => {
        event.preventDefault();
        if (await save(draft)) setDraft(null);
      }}
    >
      <input
        autoFocus
        aria-label={`Name for ${account}`}
        maxLength={128}
        value={draft}
        onChange={(event) => setDraft(event.target.value)}
      />
      <button type="submit" disabled={busy}>
        Save
      </button>
      <button type="button" disabled={busy} onClick={() => setDraft(null)}>
        Cancel
      </button>
    </form>
  );
}
/**
 * Share for one Page. By default it renders its own Share button and owns its
 * open state; a caller can own it instead with `open` and `onOpenChange`.
 * With `trigger={false}` another control opens it: there is no Share button,
 * the panel takes focus when it opens, and Escape returns focus to
 * `returnFocus`. `trigger` can change while the panel is open (the phone
 * header and the desktop header share one instance); the draft, any message
 * and the focused field stay as they are. `panelRef` receives the open panel,
 * the element that takes focus, so the caller can move focus into it;
 * `triggerRef` receives the Share button while there is one.
 */
export function SharingControls({ session, ...options }) {
  return (
    <PageSharing
      key={`${session.identity?.principal}:${session.pageId}`}
      session={session}
      {...options}
    />
  );
}
function PageSharing({
  session,
  inheritedProject,
  trigger = true,
  open: requested,
  onOpenChange,
  returnFocus,
  panelRef,
  triggerRef,
}) {
  const [own, setOwn] = useState(false),
    [previewOpen, setPreviewOpen] = useState(false),
    [email, setEmail] = useState(""),
    [role, setRole] = useState("viewer"),
    [copyError, setCopyError] = useState(""),
    [message, setMessage] = useState(""),
    [copyMessage, setCopyMessage] = useState("");
  const cache = useMemo(() => createSharingAccess(session), [session]);
  const state = useSyncExternalStore(cache.subscribe, cache.getSnapshot);
  const available = sharingAvailable(session);
  const value =
      available && (!state.value?.access.canManageAccess || session.canManageAccess)
        ? state.value
        : null,
    busy = state.busy,
    error = state.error?.message || copyError,
    loading = available && !value && !state.error;
  const controlled = requested !== undefined;
  const open = controlled ? requested : own;
  const changeOpen = useRef(null);
  changeOpen.current = controlled ? (value) => onOpenChange?.(value) : setOwn;
  const detached = useRef(!trigger);
  detached.current = !trigger;
  // Where Escape sends focus, read when the key arrives.
  const escapeTarget = useRef(null);
  escapeTarget.current = () => (trigger ? button : returnFocus)?.current;
  const root = useRef(null),
    button = useRef(null),
    dialog = useRef(null),
    epoch = useRef(0),
    proofExpired = useRef(false);
  useEffect(() => {
    cache.activate();
    return () => cache.dispose();
  }, [cache]);
  // Start before Share is opened. Re-check when session authority changes, but
  // not on ordinary document edits or popover close/reopen.
  useEffect(() => {
    cache.invalidate();
    if (available) void cache.read().catch(() => {});
  }, [
    cache,
    available,
    session.canManageAccess,
    session.access?.revision,
    session.access?.generation,
  ]);
  useEffect(() => {
    if (!open) return;
    ++epoch.current;
    setCopyError("");
    setMessage("");
    setCopyMessage("");
    // While company proof is expired, returning from the sign-in tab must
    // bypass the freshness window to pick up the renewed proof.
    const refresh = () => {
      if (document.visibilityState !== "hidden")
        void cache.read({ force: proofExpired.current }).catch(() => {});
    };
    refresh();
    const timer = setInterval(refresh, SHARING_FRESH_MS);
    const outside = (event) => {
      if (!root.current?.contains(event.target)) changeOpen.current(false);
    };
    const escape = (event) => {
      if (event.key === "Escape") {
        changeOpen.current(false);
        escapeTarget.current()?.focus();
      }
    };
    document.addEventListener("pointerdown", outside);
    document.addEventListener("keydown", escape);
    window.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      epoch.current++;
      clearInterval(timer);
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("keydown", escape);
      window.removeEventListener("focus", refresh);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [open, cache]);
  // Opened from another control, the panel takes focus so its contents come
  // next. Only opening moves focus; a layout switch while open leaves it.
  useEffect(() => {
    if (open && detached.current) dialog.current?.focus({ preventScroll: true });
  }, [open]);
  async function mutate(action, key) {
    if (busy || !manage) return;
    const revision = epoch.current;
    setCopyError("");
    setMessage("");
    try {
      const result = await cache.mutate(action, key);
      if (!result || revision !== epoch.current) return;
      if (key === "invite") {
        setEmail("");
        setMessage("Access updated. Copy the link to share it.");
      }
      return true;
    } catch {
      // The resource retains the error and invalidates/reloads stale access.
    }
  }
  /** Grants a colleague picked from an organization search. Resolves true
   * once the host applied it; the resource keeps any refusal as its error. */
  async function pick(change) {
    if (busy || !manage) return false;
    const revision = epoch.current;
    setCopyError("");
    setMessage("");
    try {
      const result = await cache.mutate({ action: "grant_organization_member", ...change }, "pick");
      if (!result || revision !== epoch.current) return false;
      setMessage("Access updated. Copy the link to share it.");
      return true;
    } catch {
      return false;
    }
  }
  async function copyMarkdown() {
    const revision = epoch.current;
    setCopyMessage("");
    try {
      if (!session.access?.canRead || session.accessDenied) throw Error("Page access changed");
      await navigator.clipboard.writeText(pageMarkdown(session.markdownProjection()));
      if (revision === epoch.current) setCopyMessage("Markdown copied.");
    } catch {
      if (revision === epoch.current) setCopyMessage("Could not copy the Markdown. Try again.");
    }
  }
  async function copyLink() {
    const revision = epoch.current;
    try {
      // The same link the document menu's Copy link gives (copyLinkPath):
      // a Project's content copies its Project, and a Page carries its
      // title's slug.
      const shown = readPageRoute(location.href);
      const id = shown.kind === "project" ? shown.projectId : session.pageId;
      await navigator.clipboard.writeText(
        location.origin + copyLinkPath(id, location.href, sessionTitle(session)),
      );
      if (revision === epoch.current) setMessage("Link copied.");
    } catch {
      if (revision === epoch.current) setCopyError("Could not copy the link.");
    }
  }
  const manage = available && !!session.canManageAccess && !!value?.access.canManageAccess;
  const showInvite =
    manage ||
    (!value &&
      available &&
      !!session.canManageAccess &&
      session.access?.role === "owner" &&
      ![401, 403, 404].includes(state.error?.status));
  const linkAccess = manage ? linkAccessProjection(value) : null;
  proofExpired.current = !!linkAccess?.expired;
  return (
    <div className="page-sharing" ref={root}>
      {trigger && (
        <button
          ref={(node) => {
            button.current = node;
            if (triggerRef) triggerRef.current = node;
          }}
          className="subtle-button"
          aria-expanded={open}
          aria-haspopup="dialog"
          onClick={() => changeOpen.current(!open)}
        >
          <Share2 size={17} aria-hidden="true" />
          <span>Share</span>
        </button>
      )}
      {open && (
        <div
          ref={(node) => {
            dialog.current = node;
            if (panelRef) panelRef.current = node;
          }}
          className="page-sharing-popover"
          role="dialog"
          aria-label="Share Page"
          tabIndex={trigger ? undefined : -1}
        >
          {manage && previewOpen ? (
            <PublishedPreview session={session} onBack={() => setPreviewOpen(false)} />
          ) : (
            <>
              <SharingPanel
                resourceLabel="Page"
                title="Share Page"
                description={
                  showInvite
                    ? (emailInvitationNote(value) ?? "Invite by email, then share the link.")
                    : session.access?.role === "viewer"
                      ? "You can view this Page. Only the owner can invite people."
                      : session.access?.role === "commenter"
                        ? "You can view and comment on this Page. Only the owner can invite people."
                        : "Only the owner can invite people."
                }
                sections={{
                  publicAccess: false,
                  invites: showInvite,
                  accessRequests: false,
                  runtimeAccess: false,
                }}
                emptyAccessMessage={
                  inheritedProject
                    ? "No direct collaborators are listed."
                    : manage
                      ? "Only you have access."
                      : "Access is managed by the Page owner."
                }
                accessProjection={projection(value, manage)}
                busyAction={busy}
                copyLinkLabel="Copy link"
                compactCopyLinkLabel="Copy link"
                onCopyLink={copyLink}
                formError={error || null}
                message={showInvite ? message || null : error || message || null}
                messageKind={error ? "error" : "info"}
                inviteEmail={email}
                onInviteEmailChange={setEmail}
                inviteScope={role}
                onInviteScopeChange={setRole}
                inviteReady={!busy && !!email.trim() && manage}
                onSubmitInvite={(event) => {
                  event.preventDefault();
                  void mutate({ action: "invite", email, role }, "invite");
                }}
                renderAccessRowDetail={(row) =>
                  manage &&
                  row.editableLabel && (
                    <MemberLabelEditor
                      key={row.principal}
                      row={row}
                      busy={!!busy}
                      save={(label) =>
                        mutate(
                          { action: "set_member_label", principal: row.principal, label },
                          row.id,
                        )
                      }
                    />
                  )
                }
                onRemoveAccessRow={(row) =>
                  void mutate(
                    row.kind === "invite"
                      ? { action: "revoke_invite", invite_id: row.id }
                      : { action: "set_role", principal: row.principal, role: null },
                    row.id,
                  )
                }
                onResolveAccessRequest={() => {}}
                onTogglePublicAccess={() => {}}
                publicBusy={false}
                publicEnabled={false}
                showInitialAccessLoading={loading}
                primitives={primitives}
                concealEmails
              />
              {manage && value?.memberSearch && value.organizationOptions?.length > 0 && (
                <MemberPicker
                  organizations={value.organizationOptions}
                  preferred={value.organizationAccess?.id}
                  busy={!!busy}
                  onGrant={pick}
                />
              )}
              {manage && (
                <button
                  type="button"
                  className="page-preview-entry"
                  onClick={() => setPreviewOpen(true)}
                >
                  <Image size={18} aria-hidden="true" />
                  <span>
                    <strong>Link preview</strong>
                  </span>
                  <ChevronRight size={16} aria-hidden="true" />
                </button>
              )}
              {inheritedProject && (
                <p className="page-sharing-note">
                  If {inheritedProject} has members or is shared with an organization, they also
                  have access through the Project. These settings manage this Page's direct grants
                  only.
                </p>
              )}
              {state.error && available && (
                <button
                  className="subtle-button page-sharing-retry"
                  disabled={state.refreshing || !!busy}
                  onClick={() => void cache.read({ force: true }).catch(() => {})}
                >
                  Retry sharing settings
                </button>
              )}
              {linkAccess && (
                <LinkAccess
                  linkAccess={linkAccess}
                  resource="Page"
                  busy={!!busy}
                  refreshing={!!state.refreshing}
                  onChange={(change) => void mutate(change, "domain-view")}
                  onRefresh={() => void cache.read({ force: true }).catch(() => {})}
                />
              )}
              <div className="page-sharing-export">
                <button
                  type="button"
                  className="subtle-button"
                  disabled={!session.access?.canRead || session.accessDenied}
                  onClick={copyMarkdown}
                >
                  <Copy size={16} aria-hidden="true" /> Copy as Markdown
                </button>
                <p className="copy-status" role="status" aria-live="polite" aria-atomic="true">
                  {copyMessage}
                </p>
              </div>
            </>
          )}
        </div>
      )}
    </div>
  );
}
