// @ts-check
import React, { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { ChevronRight, Copy, Image, Share2 } from "lucide-react";
import { SharingPanel, nativePrimitives } from "@nteract/sharing-panel";

/** Grantable Page roles and their labels, weakest first. */
import { ROLE_LABELS } from "./sharing-roles.mjs";
export { ROLE_LABELS } from "./sharing-roles.mjs";
import "./sharing-panel.css";
import { createSharingAccess, sharingAvailable, SHARING_FRESH_MS } from "./sharing-access.mjs";
import {
  directMemberLabel,
  emailInvitationNote,
  linkAccessProjection,
} from "./sharing-projection.mjs";
import { LinkAccess } from "./LinkAccess.jsx";
import { MemberPicker } from "./MemberPicker.jsx";
import { pageMarkdown } from "../model/markdown-export.mjs";
import { copyLinkPath, readPageRoute } from "../shared/routes.mjs";
import { sessionTitle } from "./address-slug.mjs";

import { PublishedPreview } from "./PublishedPreview.jsx";

/**
 * @typedef {import("@nteract/sharing-panel").SharingAccessRow} SharingAccessRow
 * @typedef {import("@nteract/sharing-panel").SharingAccessProjection<PageSharingRow>} PageSharingProjection
 * @typedef {import("@nteract/sharing-panel").SharingInviteScope} SharingInviteScope
 * @typedef {import("@nteract/sharing-panel").SharingPrimitives} SharingPrimitives
 * @typedef {SharingAccessRow & { principal?: string }} PageSharingRow
 * @typedef {{
 *   principal: string;
 *   role: string;
 *   displayName?: string | null;
 *   email?: string | null;
 * }} PageSharingMember
 * @typedef {{
 *   id: string;
 *   email: string;
 *   role: string;
 * }} PageSharingInvite
 * @typedef {{
 *   access?: { canManageAccess?: boolean; revision?: number; [key: string]: unknown };
 *   owner?: { principal?: string; displayName?: string | null };
 *   members?: readonly PageSharingMember[];
 *   invites?: readonly PageSharingInvite[];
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
 *   [key: string]: unknown;
 * }} PageSharingAccessValue
 * @typedef {import("./sharing-access.mjs").SharingSessionLike & {
 *   identity?: { principal?: string; displayName?: string | null; email?: string | null } | null;
 *   access?: {
 *     canRead?: boolean;
 *     role?: string;
 *     revision?: number;
 *     generation?: number;
 *   } | null;
 *   doc?: { title?: unknown } | null;
 *   hidden?: boolean;
 *   subscribe?: (listener: () => void) => () => void;
 *   snapshot?: () => { title?: string } | null | undefined;
 *   markdownProjection?: () => import("../model/markdown-export.mjs").ProjectedPage;
 * }} SharingControlsSession
 * @typedef {{
 *   session: SharingControlsSession;
 *   inheritedProject?: string | null;
 *   trigger?: boolean;
 *   open?: boolean;
 *   onOpenChange?: (open: boolean) => void;
 *   returnFocus?: import("react").RefObject<HTMLElement | null> | null;
 *   panelRef?: import("react").RefObject<HTMLElement | null> | null;
 *   triggerRef?: import("react").RefObject<HTMLButtonElement | null> | null;
 * }} SharingControlsProps
 */

/** @type {Record<string, string>} */
const ROLE_MAP = ROLE_LABELS;
/**
 * @param {string} role
 * @returns {string}
 */
const roleLabel = (role) => ROLE_MAP[role] ?? ROLE_LABELS.viewer;
// Pages adds Can comment to the shared panel's invite roles.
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
      {Object.entries(ROLE_LABELS).map(([role, label]) => (
        <option key={role} value={role}>
          {label}
        </option>
      ))}
    </select>
  ),
};

/**
 * @param {PageSharingAccessValue | null} value
 * @param {boolean} manage
 * @returns {PageSharingProjection}
 */
function projection(value, manage) {
  /** @type {PageSharingRow[]} */
  const rows = [];
  /**
   * @param {Partial<PageSharingRow> & { id: string; kind: PageSharingRow["kind"]; label: string; badge: string; removable: boolean }} item
   * @returns {PageSharingRow}
   */
  const row = (item) => ({
    detail: "",
    title: item.label,
    stateLabel: null,
    stateTone: null,
    ...item,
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
 * @param {SharingControlsProps} props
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
/** @param {SharingControlsProps} props */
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
  const rawValue = /** @type {PageSharingAccessValue | null} */ (state.value);
  const stateError =
    state.error !== null && typeof state.error === "object"
      ? /** @type {{ message?: string; status?: number }} */ (state.error)
      : null;
  const value =
      available && (!rawValue?.access?.canManageAccess || session.canManageAccess)
        ? rawValue
        : null,
    busy = state.busy,
    error = stateError?.message || copyError,
    loading = available && !value && !state.error;
  const controlled = requested !== undefined;
  const open = controlled ? requested : own;
  /** @type {(next: boolean) => void} */
  const setOpen = controlled ? (next) => onOpenChange?.(next) : (next) => setOwn(next);
  const changeOpen = useRef(setOpen);
  changeOpen.current = setOpen;
  const detached = useRef(!trigger);
  detached.current = !trigger;
  // Where Escape sends focus, read when the key arrives.
  /** @type {import("react").RefObject<() => HTMLElement | null | undefined>} */
  const escapeTarget = useRef(() => (trigger ? button : returnFocus)?.current);
  escapeTarget.current = () => (trigger ? button : returnFocus)?.current;
  /** @type {import("react").RefObject<HTMLDivElement | null>} */
  const root = useRef(null);
  /** @type {import("react").RefObject<HTMLButtonElement | null>} */
  const button = useRef(null);
  /** @type {import("react").RefObject<HTMLDivElement | null>} */
  const dialog = useRef(null);
  const epoch = useRef(0),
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
    /** @param {PointerEvent} event */
    const outside = (event) => {
      const target = /** @type {Node | null} */ (event.target);
      if (!root.current?.contains(target)) changeOpen.current(false);
    };
    /** @param {KeyboardEvent} event */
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
  /**
   * @param {Record<string, unknown>} action
   * @param {string} key
   */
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
    } catch {
      // The resource retains the error and invalidates/reloads stale access.
    }
  }
  /** Grants a colleague picked from an organization search. Resolves true
   * once the host applied it; the resource keeps any refusal as its error.
   * @param {{ organization_id: string; member_id: string; role: string }} change
   * @returns {Promise<boolean>}
   */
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
      if (!session.access?.canRead || session.accessDenied || !session.markdownProjection)
        throw Error("Page access changed");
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
      const titleSession = /** @type {import("./address-slug.mjs").TitleSessionLike} */ (session);
      await navigator.clipboard.writeText(
        location.origin + copyLinkPath(id, location.href, sessionTitle(titleSession)),
      );
      if (revision === epoch.current) setMessage("Link copied.");
    } catch {
      if (revision === epoch.current) setCopyError("Could not copy the link.");
    }
  }
  const manage = available && !!session.canManageAccess && !!value?.access?.canManageAccess;
  const showInvite =
    manage ||
    (!value &&
      available &&
      !!session.canManageAccess &&
      session.access?.role === "owner" &&
      ![401, 403, 404].includes(stateError?.status ?? -1));
  const linkAccess = manage ? linkAccessProjection(value) : null;
  proofExpired.current = !!linkAccess?.expired;
  const inviteScope = /** @type {SharingInviteScope} */ (/** @type {unknown} */ (role));
  const organizations = value?.organizationOptions ?? [];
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
                inviteScope={inviteScope}
                onInviteScopeChange={setRole}
                inviteReady={!busy && !!email.trim() && manage}
                onSubmitInvite={(event) => {
                  event.preventDefault();
                  void mutate({ action: "invite", email, role }, "invite");
                }}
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
              {manage && value?.memberSearch && organizations.length > 0 && (
                <MemberPicker
                  organizations={organizations}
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
