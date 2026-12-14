// A Page or Project open that the host refuses because this account can't
// read the target gets its own screen, in place of an error banner over the
// library. The host answers a missing Page and a Page the caller can't read
// with the same `page_access_denied` (shared/admission.ts), and a missing
// Project and an unreadable one with the same `project_not_found`, so the
// screen never says the target exists.
//
//   none ─refused─▶ shown ─cleared─▶ none
//
// States:
// - none: no refusal on screen.
// - shown: `{ kind, targetId, principal }`. `kind` is "page" or "project",
//   `targetId` the id the address named, and `principal` the account the
//   host refused. The driver clears it when the signed-in account changes,
//   so a refusal on screen is always the signed-in account's.
//
// Events:
// - refused `{ refusal }`: noAccessRefusal's answer for a failed open. A
//   newer refusal replaces the one on screen.
// - cleared: a navigation started, a session installed, or the signed-in
//   account changed.
//
// No effects: the screen's one action, going to the library, is a
// navigation the driver owns.

export type NoAccessKind = "page" | "project";
export type NoAccessRefusal = { kind: NoAccessKind; targetId: string; principal: string };
export type NoAccessState =
  | { name: "none" }
  | { name: "shown"; kind: NoAccessKind; targetId: string; principal: string };
export type NoAccessEvent =
  | { type: "refused"; refusal?: Partial<NoAccessRefusal> | null }
  | { type: "cleared" };

export const STATES: readonly ("none" | "shown")[] = Object.freeze(["none", "shown"]);

export const EVENTS: readonly ("refused" | "cleared")[] = Object.freeze(["refused", "cleared"]);

export const NO_ACCESS_INITIAL: Readonly<NoAccessState> = Object.freeze({ name: "none" });

/**
 * The next state. Pure: an event that changes nothing returns the same
 * state object.
 */
export function noAccessStep(state: NoAccessState, event: NoAccessEvent): NoAccessState {
  if (!STATES.includes(state?.name)) throw Error(`Unknown no-access state ${state?.name}`);
  switch (event?.type) {
    case "refused": {
      const { kind, targetId, principal } = event.refusal ?? {};
      if ((kind !== "page" && kind !== "project") || !targetId || !principal) return state;
      return { name: "shown", kind, targetId, principal };
    }
    case "cleared":
      return state.name === "none" ? state : NO_ACCESS_INITIAL;
  }
  const unknownEvent = event as { type?: unknown } | null | undefined;
  throw Error(`Unknown no-access event ${unknownEvent?.type}`);
}

const pageDenied = (error: unknown) => {
  const err = error as { status?: unknown; code?: unknown } | null | undefined;
  return err?.status === 403 && err.code === "page_access_denied";
};

const projectMissing = (error: unknown) => {
  const err = error as { status?: unknown; code?: unknown } | null | undefined;
  return err?.status === 404 && err.code === "project_not_found";
};

/**
 * Whether a failed open is this account being unable to read its target,
 * as `{ kind, targetId, principal }` for the `refused` event, or null when
 * the error belongs elsewhere: a format refusal (unopened-page.ts), a Page
 * in Trash, a 401 (the sign-in prompt), a transient failure (the banner), or
 * an open that is no longer `current` because the person navigated away.
 * `projectId` is set for a Project address, where only get_project's
 * project_not_found counts. Once get_project has answered, the Project
 * exists and this account reads it, so a refusal from its content Page keeps
 * the banner and the Project's retry screen.
 */
export function noAccessRefusal(
  error: unknown,
  {
    current,
    pageId,
    projectId,
    principal,
  }: {
    current?: boolean;
    pageId?: string | null;
    projectId?: string | null;
    principal?: string | null;
  },
): NoAccessRefusal | null {
  if (!current || !principal) return null;
  if (projectId)
    return projectMissing(error) ? { kind: "project", targetId: projectId, principal } : null;
  return pageId && pageDenied(error) ? { kind: "page", targetId: pageId, principal } : null;
}

export const NO_ACCESS_HEADING = "No access";

/**
 * The screen's body: what the refusal means for `kind`, then the signed-in
 * account by the name its menu shows and its organization memberships when
 * reported (`organizations` is an array on directory-backed deployments, even
 * when empty).
 */
export function noAccessMessage(
  kind: NoAccessKind | string,
  accountName?: string | null | undefined,
  organizations?: readonly string[] | null | undefined,
): string {
  const noun = kind === "project" ? "Project" : "Page";
  const refusal = `This ${noun} doesn't exist, or it isn't shared with your account.`;
  const orgNames = Array.isArray(organizations)
    ? organizations.map((name) => name.trim()).filter(Boolean)
    : null;
  if (accountName) {
    if (orgNames && orgNames.length > 0) {
      return `${refusal} You're signed in as ${accountName} (${orgNames.join(", ")}).`;
    }
    if (orgNames && orgNames.length === 0) {
      return `${refusal} You're signed in as ${accountName} with no organization memberships.`;
    }
    return `${refusal} You're signed in as ${accountName}.`;
  }
  if (orgNames && orgNames.length > 0) {
    return `${refusal} Your current account belongs to ${orgNames.join(", ")}.`;
  }
  return refusal;
}
