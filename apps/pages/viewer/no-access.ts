// A Page or Project open that the host refuses because this account can't
// read the target gets its own screen, in place of an error banner over the
// library. The host answers a missing Page and a Page the caller can't read
// with the same `page_access_denied` (shared/admission.ts), and a missing
// Project and an unreadable one with the same `project_not_found`, so the
// screen never says the target exists.
//
//   none ─refused─▶ shown ─cleared─▶ none
//                     shown ─projects─▶ listed ─cleared─▶ none
//
// States:
// - none: no refusal on screen.
// - shown: `{ kind, targetId, principal, unlisted }`. `kind` is "page" or
//   "project", `targetId` the id the address named, and `principal` the
//   account the host refused. The driver clears it when the signed-in account
//   changes, so a refusal on screen is always the signed-in account's.
//   `unlisted` says an answer of the account's Projects lacked a refused
//   Project.
// - listed: `{ targetId, principal }`. The refused Project is among the
//   account's Projects again, so the driver opens it again, which clears
//   this.
//
// Events:
// - refused `{ refusal }`: noAccessRefusal's answer for a failed open. A
//   newer refusal replaces the one on screen.
// - projects `{ projectIds }`: the account's Projects, as list_projects
//   answered. Only a Project seen missing and then present is listed: a list
//   that holds a refused Project throughout may be out of date.
// - cleared: a navigation started, a session installed, or the signed-in
//   account changed.
//
// The driver owns navigation. Signing in again is a browser navigation.

export type NoAccessKind = "page" | "project";
export type NoAccessRefusal = { kind: NoAccessKind; targetId: string; principal: string };
export type NoAccessState =
  | { name: "none" }
  | { name: "shown"; kind: NoAccessKind; targetId: string; principal: string; unlisted: boolean }
  | { name: "listed"; targetId: string; principal: string };
export type NoAccessEvent =
  | { type: "refused"; refusal?: Partial<NoAccessRefusal> | null }
  | { type: "projects"; projectIds: readonly string[] }
  | { type: "cleared" };

export const STATES: readonly NoAccessState["name"][] = Object.freeze(["none", "shown", "listed"]);

export const EVENTS: readonly NoAccessEvent["type"][] = Object.freeze([
  "refused",
  "projects",
  "cleared",
]);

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
      return { name: "shown", kind, targetId, principal, unlisted: false };
    }
    case "projects": {
      if (state.name !== "shown" || state.kind !== "project") return state;
      const listed = event.projectIds.includes(state.targetId);
      if (!listed) return state.unlisted ? state : { ...state, unlisted: true };
      return state.unlisted
        ? { name: "listed", targetId: state.targetId, principal: state.principal }
        : state;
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
 * account and the organizations verified for this session, when reported.
 */
export function noAccessMessage(
  kind: NoAccessKind | string,
  accountName?: string | null | undefined,
  organizations?: readonly string[] | null | undefined,
): string {
  const noun = kind === "project" ? "Project" : "Page";
  const refusal = `This ${noun} doesn't exist, or it isn't shared with your account.`;
  const names = organizations
    ?.map((name) => name.trim())
    .filter(Boolean)
    .join(", ");
  const signedIn = accountName ? " You're signed in as " + accountName : "";
  if (names) {
    return accountName
      ? `${refusal}${signedIn} (${names}).`
      : `${refusal} Signed in with ${names}.`;
  }
  const message = signedIn ? refusal + signedIn + "." : refusal;
  return organizations?.length === 0
    ? message + " No organizations are verified for this session."
    : message;
}
