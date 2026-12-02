// @ts-check
/**
 * A viewer's Page session as a state machine.
 *
 * One PageSession owns one Page replica in this tab: its IndexedDB checkpoint,
 * its native backend and identity lock, and its sockets. The phase says what
 * the session may still do with them.
 *
 * States:
 * - opening: start() is loading the replica; nothing is installed yet.
 * - open: syncing and, when access allows, editable.
 * - paused: the replica keeps its edits but stops syncing. `reason` is the
 *   strongest pause: `access` (the host denied this account), `trash` (the
 *   Page is in its owner's Trash), `reload` (the grant changed, so this replica
 *   must be archived and replaced), or `auth` (sign in again). `auth: true` on
 *   an access, trash or reload pause says sign-in is also required.
 * - draining: the session is being left. It keeps syncing until its receipt,
 *   a pause, or CLOSE_DRAIN_MS, so leaving never drops a save. It carries the
 *   same pause fields as `paused`.
 * - checkpointing: close() is writing the final IndexedDB checkpoint. With
 *   `archive: true` it is instead archiving a reload-required replica before
 *   retiring its key; the session stays live, and `reason`/`auth` are the pause
 *   it returns to if archiving fails.
 * - closed: the final checkpoint settled; the backend release may still be
 *   running. `checkpointWritten` says an IndexedDB record holds every edit
 *   this replica accepted. `archived` says an access reload archived it and
 *   its replacement still has to install: Reload current Page stays offered
 *   and retries the open without archiving again.
 * - retiring: the host refused this account (`reason: "access"`: its access
 *   was removed, or the Page is missing to it, purged included) or the Page
 *   is gone (`reason: "deleted"`). The Page stops rendering at once. The
 *   stored checkpoint and the live replica's snapshot are being written to the
 *   recovery archive, with a marker in the checkpoint's place. The backend is
 *   not released yet, unless `released` says a close already released it. A
 *   leave waits for the archive; the session's close covers both.
 * - retired: the archive and marker are written; the backend release has
 *   started or finished. Reopening shows the refusal, never the copy. A
 *   re-grant opens a new session.
 * - retireFailed: the archive write failed, so the copy exists only in this
 *   tab's memory export and the untouched checkpoint. The backend release has
 *   started or finished. The notice offers that export and a retry; the
 *   reload gate keeps it as an unsaved record. The checkpoint stays as it
 *   was, so a later open renders it until the host refuses again, which
 *   retires it again. A transient host failure never reaches a retirement
 *   state. With `held`, capturing the live copy failed before anything was
 *   archived: the backend and both documents stay for Try again, and leaving
 *   releases them.
 *
 * `drained` and `saved` record how a session was left: through the drain, and
 * whether the host had every edit when the drain ended. The reload gate keeps
 * a record of Pages left with unsaved edits.
 *
 * Events: `opened` (start() finished; `denied` when the cached access fact
 * denies reading), `accessChanged` (the host's or another tab's access fact:
 * `grant` same, changed, denied, revoked or deleted; `tab` when another tab
 * already wrote it). `denied` keeps the copy, as for a refusal without a
 * code; `revoked` is the host's `page_access_denied` or a role of none;
 * `deleted` is a 404 carrying `page_deleted`. `signIn` (an authentication result), `trash` (the host
 * answered that the Page is in its owner's Trash), `restore` (the owner
 * restored the previewed Page, so the read-only preview leaves),
 * `reloadAccess` (Reload current Page), `leave` (the host releases the
 * session, through the drain or by closing at once), `drained`,
 * `checkpointOk`, `checkpointFail` (`deleted` when another tab marked the
 * Page deleted), `retireOk`, `retireFail` (`held` when capturing the live
 * copy failed, so nothing was archived) and `retireRetry` (the person asks a
 * failed archive to try again).
 *
 * Effects: `disconnect` closes sockets and stops reconnecting; `persistLocal`
 * writes the access fact and a checkpoint to IndexedDB; `drain` waits for the
 * receipt; `checkpoint` flushes and writes the final checkpoint; `archive`
 * keeps a recovery record and a reset marker before a key is retired;
 * `release` shuts the backend down and frees the identity lock; `reopen` opens
 * the replacement session; `retire` writes the local copy to the recovery
 * archive and leaves the state's marker; `rekey` moves an opening session to
 * the replica key the host's grant names.
 */
import { defineMachine, reject } from "../shared/machine.mjs";

/**
 * @typedef {"auth" | "access" | "trash" | "reload"} PauseReason
 * @typedef {"access" | "trash" | "reload"} AccessPauseReason
 * @typedef {"access" | "deleted"} RetireReason
 * @typedef {"same" | "changed" | "denied" | "revoked" | "deleted"} GrantOutcome
 * @typedef {{ access: AccessPauseReason | "none"; auth: boolean }} PauseBreakdown
 * @typedef {
 *   | { name: "opening" }
 *   | { name: "open" }
 *   | { name: "paused"; reason: PauseReason; auth?: true }
 *   | { name: "draining"; reason?: PauseReason; auth?: true }
 *   | { name: "checkpointing"; drained: boolean; saved?: boolean; archive?: true; reason?: PauseReason; auth?: true }
 *   | { name: "closed"; checkpointWritten: boolean; drained: boolean; saved?: boolean; archived?: true }
 *   | { name: "retiring"; reason: RetireReason; released?: true }
 *   | { name: "retired"; reason: RetireReason }
 *   | { name: "retireFailed"; reason: RetireReason; held?: true }
 * } ViewerSessionState
 * @typedef {
 *   | { type: "opened"; denied: boolean }
 *   | { type: "accessChanged"; grant: GrantOutcome; tab?: true }
 *   | { type: "signIn"; ok: boolean }
 *   | { type: "trash" }
 *   | { type: "restore" }
 *   | { type: "reloadAccess" }
 *   | { type: "leave"; drain: boolean }
 *   | { type: "drained"; saved: boolean }
 *   | { type: "checkpointOk" }
 *   | { type: "checkpointFail"; deleted: boolean }
 *   | { type: "retireOk" }
 *   | { type: "retireFail"; held?: true }
 *   | { type: "retireRetry" }
 * } ViewerSessionEvent
 * @typedef {"disconnect" | "persistLocal" | "drain" | "checkpoint" | "archive" | "release" | "reopen" | "retire" | "rekey"} ViewerSessionEffectType
 * @typedef {{ type: ViewerSessionEffectType }} ViewerSessionEffect
 */

export const PAUSE_REASONS = Object.freeze(["auth", "access", "trash", "reload"]);
const ACCESS_PAUSES = new Set(["access", "trash", "reload"]);
const GRANTS = new Set(["same", "changed", "denied", "revoked", "deleted"]);
export const RETIRE_REASONS = Object.freeze(["access", "deleted"]);
const RETIRED = ["retiring", "retired", "retireFailed"];
const RETIRE_RESULT = "the interpreter delivers a retirement result only while retiring";
const CHECKPOINT_RESULT = "the interpreter delivers a checkpoint result only while checkpointing";
const RETRY_OFFERED = "only a failed archive offers Try again";

/**
 * @param {boolean} condition
 * @param {string} message
 */
const check = (condition, message) => {
  if (!condition) throw new Error(message);
};
/**
 * @param {Record<string, unknown>} value
 * @param {readonly string[]} keys
 */
const only = (value, keys) => {
  for (const key of Object.keys(value)) check(keys.includes(key), `unexpected field ${key}`);
};
/** @param {unknown} value */
const isBoolean = (value) => typeof value === "boolean";
/**
 * @param {unknown} value
 * @param {string} field
 */
const flag = (value, field) =>
  check(value === undefined || value === true, `${field} is true or absent`);

/**
 * @param {Record<string, unknown>} state
 * @param {boolean} required
 */
function pauseFields(state, required) {
  if (required)
    check(
      typeof state.reason === "string" && PAUSE_REASONS.includes(state.reason),
      "reason must be a pause reason",
    );
  else
    check(
      state.reason === undefined ||
        (typeof state.reason === "string" && PAUSE_REASONS.includes(state.reason)),
      "bad reason",
    );
  flag(state.auth, "auth");
  check(
    !state.auth || (typeof state.reason === "string" && ACCESS_PAUSES.has(state.reason)),
    "auth marks an access, trash or reload pause",
  );
}

/** @param {Record<string, unknown>} state */
function leaving(state) {
  check(isBoolean(state.drained), "drained must be a boolean");
  check(isBoolean(state.saved) === state.drained, "saved is recorded only for a drained session");
}

/** @param {Record<string, unknown>} value */
const fieldless = (value) => only(value, ["name"]);
/** @param {Record<string, unknown>} state */
function retiredState(state) {
  only(state, ["name", "reason"]);
  check(
    typeof state.reason === "string" && RETIRE_REASONS.includes(state.reason),
    "reason must be access or deleted",
  );
}
/** @param {Record<string, unknown>} state */
function retireFailedState(state) {
  only(state, ["name", "reason", "held"]);
  check(
    typeof state.reason === "string" && RETIRE_REASONS.includes(state.reason),
    "reason must be access or deleted",
  );
  flag(state.held, "held");
}
/** @param {readonly string[]} keys */
const typed = (keys) => /** @param {Record<string, unknown>} value */ (value) =>
  only(value, ["type", ...keys]);

export const viewerSessionSpec = Object.freeze({
  name: "viewer-session",
  states: [
    "opening",
    "open",
    "paused",
    "draining",
    "checkpointing",
    "closed",
    "retiring",
    "retired",
    "retireFailed",
  ],
  events: [
    "opened",
    "accessChanged",
    "signIn",
    "trash",
    "restore",
    "reloadAccess",
    "leave",
    "drained",
    "checkpointOk",
    "checkpointFail",
    "retireOk",
    "retireFail",
    "retireRetry",
  ],
  unreachable: [
    ["opening", "restore", "Restore is offered only on an installed session"],
    ["opening", "reloadAccess", "Reload current Page is offered only on an installed session"],
    ["opening", "drained", "the interpreter delivers drained only while draining"],
    [
      "opening",
      "checkpointOk",
      "the interpreter delivers a checkpoint result only while checkpointing",
    ],
    [
      "opening",
      "checkpointFail",
      "the interpreter delivers a checkpoint result only while checkpointing",
    ],
    ["open", "opened", "start() reports opened once, before the session is installed"],
    ["open", "drained", "the interpreter delivers drained only while draining"],
    [
      "open",
      "checkpointOk",
      "the interpreter delivers a checkpoint result only while checkpointing",
    ],
    [
      "open",
      "checkpointFail",
      "the interpreter delivers a checkpoint result only while checkpointing",
    ],
    ["paused", "opened", "a pause while opening aborts start(), which then closes the session"],
    ["paused", "drained", "the interpreter delivers drained only while draining"],
    [
      "paused",
      "checkpointOk",
      "the interpreter delivers a checkpoint result only while checkpointing",
    ],
    [
      "paused",
      "checkpointFail",
      "the interpreter delivers a checkpoint result only while checkpointing",
    ],
    ["draining", "opened", "start() reports opened once, before the session is installed"],
    [
      "draining",
      "restore",
      "the host released a draining session; Restore acts on the installed one",
    ],
    [
      "draining",
      "reloadAccess",
      "the host released a draining session; Reload acts on the installed one",
    ],
    ["draining", "leave", "the host leaves a session once; deletion closes through accessChanged"],
    [
      "draining",
      "checkpointOk",
      "the interpreter delivers a checkpoint result only while checkpointing",
    ],
    [
      "draining",
      "checkpointFail",
      "the interpreter delivers a checkpoint result only while checkpointing",
    ],
    ["checkpointing", "opened", "start() reports opened once, before the session is installed"],
    ["checkpointing", "restore", "Restore is hidden while closing or while access is paused"],
    ["checkpointing", "drained", "the interpreter delivers drained only while draining"],
    ["closed", "opened", "start() reports opened once, before the session is installed"],
    ["closed", "restore", "a closed session is no longer installed"],
    ["closed", "drained", "the interpreter delivers drained only while draining"],
    [
      "closed",
      "checkpointOk",
      "the interpreter delivers a checkpoint result only while checkpointing",
    ],
    [
      "closed",
      "checkpointFail",
      "the interpreter delivers a checkpoint result only while checkpointing",
    ],
    ...["opening", "open", "paused", "draining", "checkpointing", "closed"].flatMap((state) => [
      [state, "retireOk", RETIRE_RESULT],
      [state, "retireFail", RETIRE_RESULT],
      [state, "retireRetry", RETRY_OFFERED],
    ]),
    ["retiring", "retireRetry", RETRY_OFFERED],
    ["retired", "retireRetry", RETRY_OFFERED],
    ...RETIRED.flatMap((state) => [
      [state, "opened", "start() reports opened once, before the session is installed"],
      [state, "restore", "a retired copy can't be restored"],
      [state, "drained", "the interpreter delivers drained only while draining"],
      [state, "checkpointOk", CHECKPOINT_RESULT],
      [state, "checkpointFail", CHECKPOINT_RESULT],
    ]),
    ...["retired", "retireFailed"].flatMap((state) => [
      [state, "retireOk", RETIRE_RESULT],
      [state, "retireFail", RETIRE_RESULT],
    ]),
  ],
  cases: {
    "opening/opened": ["readable", "denied"],
    "opening/accessChanged": ["same", "changed", "denied", "revoked", "deleted"],
    "opening/signIn": ["ok", "failed"],
    "open/accessChanged": ["same", "changed", "denied", "revoked", "deleted", "tab"],
    "open/signIn": ["ok", "failed"],
    "open/leave": ["drain", "close"],
    "paused/accessChanged": [
      "same-clears-access",
      "same-keeps-sign-in",
      "same-clears-reload",
      "changed",
      "denied-keeps-sign-in",
      "revoked",
      "deleted",
      "tab",
    ],
    "paused/signIn": ["ok-resumes", "ok-keeps-access", "failed-repeats", "failed-adds-sign-in"],
    "paused/restore": ["sign-in", "access-paused"],
    "paused/reloadAccess": ["reload", "reload-with-sign-in", "not-reload"],
    "paused/leave": ["drain", "close"],
    "draining/accessChanged": ["same", "changed", "denied", "revoked", "deleted"],
    "draining/signIn": ["ok", "failed"],
    "draining/drained": ["saved", "unsaved", "paused"],
    "checkpointing/accessChanged": ["closing", "archiving", "revoked", "deleted"],
    "checkpointing/signIn": ["closing", "archiving"],
    "checkpointing/checkpointOk": ["close", "drained", "archive"],
    "checkpointing/checkpointFail": ["error", "deleted", "archive"],
    "closed/accessChanged": ["late-answer", "revoked", "deleted"],
    "closed/reloadAccess": ["archived", "not-archived"],
    "retiring/retireOk": ["release", "released"],
    "retiring/retireFail": ["release", "released", "held", "held-released"],
    "retireFailed/retireRetry": ["released", "held"],
    "retireFailed/leave": ["held", "released"],
  },
  validate: {
    states: {
      opening: fieldless,
      open: fieldless,
      /** @param {Record<string, unknown>} state */
      paused(state) {
        only(state, ["name", "reason", "auth"]);
        pauseFields(state, true);
      },
      /** @param {Record<string, unknown>} state */
      draining(state) {
        only(state, ["name", "reason", "auth"]);
        pauseFields(state, false);
      },
      /** @param {Record<string, unknown>} state */
      checkpointing(state) {
        only(state, ["name", "drained", "saved", "archive", "reason", "auth"]);
        leaving(state);
        flag(state.archive, "archive");
        if (state.archive) {
          check(!state.drained, "an archive is not a drained close");
          pauseFields(state, false);
        } else
          check(state.reason === undefined && state.auth === undefined, "only an archive pauses");
      },
      /** @param {Record<string, unknown>} state */
      closed(state) {
        only(state, ["name", "checkpointWritten", "drained", "saved", "archived"]);
        check(isBoolean(state.checkpointWritten), "checkpointWritten must be a boolean");
        leaving(state);
        flag(state.archived, "archived");
        check(
          !state.archived || (Boolean(state.checkpointWritten) && !state.drained),
          "an archive wrote its record",
        );
      },
      /** @param {Record<string, unknown>} state */
      retiring(state) {
        only(state, ["name", "reason", "released"]);
        check(
          typeof state.reason === "string" && RETIRE_REASONS.includes(state.reason),
          "reason must be access or deleted",
        );
        flag(state.released, "released");
      },
      retired: retiredState,
      retireFailed: retireFailedState,
    },
    events: {
      /** @param {Record<string, unknown>} event */
      opened(event) {
        only(event, ["type", "denied"]);
        check(isBoolean(event.denied), "denied must be a boolean");
      },
      /** @param {Record<string, unknown>} event */
      accessChanged(event) {
        only(event, ["type", "grant", "tab"]);
        check(
          typeof event.grant === "string" && GRANTS.has(event.grant),
          "grant must be same, changed, denied, revoked or deleted",
        );
        flag(event.tab, "tab");
        check(
          !event.tab ||
            (typeof event.grant === "string" && ["changed", "denied"].includes(event.grant)),
          "a tab writes a pause",
        );
      },
      /** @param {Record<string, unknown>} event */
      signIn(event) {
        only(event, ["type", "ok"]);
        check(isBoolean(event.ok), "ok must be a boolean");
      },
      trash: typed([]),
      restore: typed([]),
      reloadAccess: typed([]),
      /** @param {Record<string, unknown>} event */
      leave(event) {
        only(event, ["type", "drain"]);
        check(isBoolean(event.drain), "drain must be a boolean");
      },
      /** @param {Record<string, unknown>} event */
      drained(event) {
        only(event, ["type", "saved"]);
        check(isBoolean(event.saved), "saved must be a boolean");
      },
      checkpointOk: typed([]),
      /** @param {Record<string, unknown>} event */
      checkpointFail(event) {
        only(event, ["type", "deleted"]);
        check(isBoolean(event.deleted), "deleted must be a boolean");
      },
      retireOk: typed([]),
      /** @param {Record<string, unknown>} event */
      retireFail(event) {
        only(event, ["type", "held"]);
        flag(event.held, "held");
      },
      retireRetry: typed([]),
    },
    effects: {
      disconnect: typed([]),
      persistLocal: typed([]),
      drain: typed([]),
      checkpoint: typed([]),
      archive: typed([]),
      release: typed([]),
      reopen: typed([]),
      retire: typed([]),
      rekey: typed([]),
    },
  },
});

export const REJECT = Object.freeze({
  noReload: "No access reload is pending",
  restorePaused: "Restore needs a preview whose access isn't paused",
  closing: "The session is closing",
  closed: "The session is closed",
  deleted: "The Page is deleted",
  revoked: "Access to the Page was removed",
  alreadyClosing: "The session is already closing",
  alreadyClosed: "The session is already closed",
  archiving: "An access reload is already archiving this replica",
});

/** The pause a state carries, as the access pause and whether sign-in is
 * also required. Only paused, draining and archiving states carry one.
 * @param {ViewerSessionState} state
 * @returns {PauseBreakdown} */
export function pauseOf(state) {
  if (
    state.name !== "paused" &&
    state.name !== "draining" &&
    !(state.name === "checkpointing" && state.archive)
  )
    return { access: "none", auth: false };
  const reason = state.reason;
  if (!reason) return { access: "none", auth: false };
  if (reason === "auth") return { access: "none", auth: true };
  return { access: reason, auth: state.auth === true };
}

/** The pause a phase reports, strongest first, or undefined.
 * @param {ViewerSessionState} state
 * @returns {PauseReason | undefined} */
export const pauseReason = (state) => {
  const { access, auth } = pauseOf(state);
  if (access !== "none") return access;
  return auth ? "auth" : undefined;
};

/** The retirement a state carries, `access` or `deleted`, or undefined.
 * @param {ViewerSessionState} state
 * @returns {RetireReason | undefined} */
export const retirementOf = (state) =>
  state.name === "retiring" || state.name === "retired" || state.name === "retireFailed"
    ? state.reason
    : undefined;

/** Whether the session still owns a live replica: it can receive changes,
 * write checkpoints and be paused.
 * @param {ViewerSessionState} state
 * @returns {boolean} */
export const isLive = (state) =>
  state.name === "opening" ||
  state.name === "open" ||
  state.name === "paused" ||
  state.name === "draining" ||
  (state.name === "checkpointing" && state.archive === true);

/**
 * @param {PauseBreakdown} pause
 * @returns {{ reason?: PauseReason; auth?: true }}
 */
function fields({ access, auth }) {
  if (access !== "none") return auth ? { reason: access, auth: true } : { reason: access };
  return auth ? { reason: "auth" } : {};
}
/** Shape a live state: `open` becomes paused when a pause remains.
 * @param {"open" | "draining" | "archive"} name
 * @param {PauseBreakdown} pause
 * @returns {ViewerSessionState} */
function liveState(name, pause) {
  const f = fields(pause);
  if (name === "open")
    return f.reason
      ? { name: "paused", reason: f.reason, ...(f.auth && { auth: f.auth }) }
      : { name: "open" };
  if (name === "archive") return { name: "checkpointing", drained: false, archive: true, ...f };
  return { name, ...f };
}
/**
 * @param {ViewerSessionState} state
 * @param {...ViewerSessionEffectType} effects
 * @returns {import("../shared/machine.mjs").TransitionResult<ViewerSessionState, ViewerSessionEffect>}
 */
const ok = (state, ...effects) => ({ state, effects: effects.map((type) => ({ type })) });
/** Start retiring the local copy. Sync stops at once; a backend a close
 * already released isn't released again.
 * @param {{ grant: GrantOutcome }} event
 * @param {{ released?: boolean }} [options]
 * @returns {import("../shared/machine.mjs").TransitionResult<ViewerSessionState, ViewerSessionEffect>} */
function retire(event, { released = false } = {}) {
  /** @type {RetireReason} */
  const reason = event.grant === "revoked" ? "access" : "deleted";
  return released
    ? ok({ name: "retiring", reason, released: true }, "retire")
    : ok({ name: "retiring", reason }, "disconnect", "retire");
}
/**
 * @param {ViewerSessionEvent} event
 * @returns {event is { type: "accessChanged"; grant: "deleted" | "revoked"; tab?: true }}
 */
const refused = (event) =>
  event.type === "accessChanged" && (event.grant === "deleted" || event.grant === "revoked");

/** Access and sign-in answers on a live session, shaped as `name`.
 * @param {ViewerSessionEvent} event
 * @param {"open" | "draining" | "archive"} name
 * @param {PauseBreakdown} pause
 * @returns {import("../shared/machine.mjs").TransitionResult<ViewerSessionState, ViewerSessionEffect> | undefined} */
function pauseStep(event, name, pause) {
  switch (event.type) {
    case "accessChanged": {
      if (event.grant === "deleted" || event.grant === "revoked") return retire(event);
      if (event.grant === "same") return ok(liveState(name, { ...pause, access: "none" }));
      /** @type {AccessPauseReason} */
      const access = event.grant === "denied" ? "access" : "reload";
      // Another tab already wrote the fact; recovery stays in its checkpoint.
      /** @type {ViewerSessionEffectType[]} */
      const effects = event.tab ? ["disconnect"] : ["disconnect", "persistLocal"];
      return ok(liveState(name, { ...pause, access }), ...effects);
    }
    case "trash":
      return ok(liveState(name, { ...pause, access: "trash" }), "disconnect", "persistLocal");
    case "signIn":
      return event.ok
        ? ok(liveState(name, { ...pause, auth: false }))
        : ok(liveState(name, { ...pause, auth: true }), "disconnect");
  }
  return undefined;
}

/**
 * @param {{ drained: boolean; saved?: boolean }} state
 * @param {boolean} checkpointWritten
 * @returns {ViewerSessionState}
 */
function closedState(state, checkpointWritten) {
  /** @type {{ name: "closed"; checkpointWritten: boolean; drained: boolean; saved?: boolean }} */
  const closed = { name: "closed", checkpointWritten, drained: state.drained };
  if (state.drained) closed.saved = state.saved;
  return closed;
}

/**
 * @param {ViewerSessionState} state
 * @param {ViewerSessionEvent} event
 * @returns {import("../shared/machine.mjs").TransitionResult<ViewerSessionState, ViewerSessionEffect>}
 */
function transition(state, event) {
  switch (state.name) {
    case "opening": {
      if (event.type === "opened")
        return ok(event.denied ? { name: "paused", reason: "access" } : { name: "open" });
      // First remote opening: no history exists yet, so pick the grant's key.
      if (event.type === "accessChanged" && event.grant === "changed" && !event.tab)
        return ok(state, "rekey");
      if (event.type === "accessChanged" && event.grant === "same") return ok(state);
      if (event.type === "signIn" && event.ok) return ok(state);
      const paused = pauseStep(event, "open", pauseOf(state));
      if (paused) return paused;
      // leave: a failed start() closes at once.
      return ok({ name: "checkpointing", drained: false }, "checkpoint");
    }
    case "open":
    case "paused": {
      const pause = pauseOf(state);
      const paused = pauseStep(event, "open", pause);
      if (paused) return paused;
      if (event.type === "restore")
        return pause.access === "none"
          ? ok(liveState("draining", pause), "drain")
          : reject(state, REJECT.restorePaused);
      if (event.type === "reloadAccess")
        return pause.access === "reload"
          ? ok(liveState("archive", pause), "archive")
          : reject(state, REJECT.noReload);
      if (event.type === "leave")
        return event.drain
          ? ok(liveState("draining", pause), "drain")
          : ok({ name: "checkpointing", drained: false }, "checkpoint");
      return reject(state, REJECT.closing);
    }
    case "draining": {
      const paused = pauseStep(event, "draining", pauseOf(state));
      if (paused) return paused;
      if (event.type === "drained")
        return ok({ name: "checkpointing", drained: true, saved: event.saved }, "checkpoint");
      return reject(state, REJECT.closing);
    }
    case "checkpointing": {
      if (event.type === "checkpointOk")
        return state.archive
          ? ok(
              { name: "closed", checkpointWritten: true, drained: false, archived: true },
              "release",
              "reopen",
            )
          : ok(closedState(state, true), "release");
      if (event.type === "checkpointFail") {
        // A failed archive leaves the replica live, still blocking Reload.
        if (state.archive) return ok(liveState("open", pauseOf(state)));
        // Another tab marked the Page deleted: keep this replica's copy too.
        if (event.deleted) return retire({ grant: "deleted" });
        return ok(closedState(state, false), "release");
      }
      if (state.archive) {
        const paused = pauseStep(event, "archive", pauseOf(state));
        if (paused) return paused;
        return reject(state, event.type === "reloadAccess" ? REJECT.archiving : REJECT.closing);
      }
      // A late refusal still archives the local copy; the release follows.
      if (refused(event)) return retire(event);
      return reject(state, event.type === "leave" ? REJECT.alreadyClosing : REJECT.closing);
    }
    case "closed":
      if (refused(event)) return retire(event, { released: true });
      if (event.type === "reloadAccess")
        return state.archived ? ok(state, "reopen") : reject(state, REJECT.closed);
      return reject(state, event.type === "leave" ? REJECT.alreadyClosed : REJECT.closed);
    case "retiring": {
      const reason = state.reason;
      // The archive settled; release the backend unless a close already did.
      if (event.type === "retireOk" || event.type === "retireFail") {
        // Nothing was captured: the backend stays for Try again.
        if (event.type === "retireFail" && event.held && !state.released)
          return ok({ name: "retireFailed", reason, held: true });
        /** @type {ViewerSessionState} */
        const next =
          event.type === "retireOk"
            ? { name: "retired", reason }
            : { name: "retireFailed", reason };
        return state.released ? ok(next) : ok(next, "release");
      }
      // The session's close already covers the archive and the release.
      if (event.type === "leave") return reject(state, REJECT.alreadyClosing);
      return reject(state, reason === "deleted" ? REJECT.deleted : REJECT.revoked);
    }
    case "retireFailed":
      // A held backend captures again and releases after the archive;
      // otherwise it is already released and only the archive runs again.
      if (event.type === "retireRetry")
        return state.held
          ? ok({ name: "retiring", reason: state.reason }, "retire")
          : ok({ name: "retiring", reason: state.reason, released: true }, "retire");
      // Leaving a held copy releases its backend; the notice and the reload
      // gate keep its best-effort copy.
      if (event.type === "leave" && state.held)
        return ok({ name: "retireFailed", reason: state.reason }, "release");
    // falls through
    case "retired":
      if (event.type === "leave") return reject(state, REJECT.alreadyClosing);
      return reject(state, state.reason === "deleted" ? REJECT.deleted : REJECT.revoked);
  }
  throw new Error(`unknown state ${/** @type {{ name?: unknown }} */ (state).name}`);
}

export const viewerSessionMachine = defineMachine({
  ...viewerSessionSpec,
  initial: /** @type {ViewerSessionState} */ ({ name: "opening" }),
  transition,
});
