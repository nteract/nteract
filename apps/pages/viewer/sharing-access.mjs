// @ts-check
import { request } from "./request.mjs";
import { monotonicNow } from "./monotonic.mjs";

/**
 * @typedef {{
 *   pageId: string;
 *   alive?: boolean;
 *   identity?: { principal?: string } | null;
 *   access?: { canRead?: boolean } | null;
 *   canManageAccess?: boolean;
 *   authRequired?: boolean;
 *   accessDenied?: boolean;
 *   accessReloadRequired?: boolean;
 *   localPage?: { registered?: boolean } | null;
 * }} SharingSessionLike
 * @typedef {{
 *   access?: { canManageAccess?: boolean; revision?: number; [key: string]: unknown };
 *   owner?: { principal?: string; [key: string]: unknown };
 *   [key: string]: unknown;
 * }} SharingAccessValue
 * @typedef {{
 *   value: SharingAccessValue | null;
 *   error: unknown;
 *   refreshing: boolean;
 *   busy: string | null;
 * }} SharingAccessSnapshot
 */

export const SHARING_FRESH_MS = 30_000;
// A missing company-email or organization proof refuses one sharing change; it
// is not a loss of Page access, so the owner's ledger stays and is reloaded
// with the new proof state.
export const COMPANY_PROOF_REQUIRED = "company_email_proof_required";
export const ORGANIZATION_PROOF_REQUIRED = "organization_proof_required";
const PROOF_REQUIRED = [COMPANY_PROOF_REQUIRED, ORGANIZATION_PROOF_REQUIRED];
// A picked colleague Kilo no longer lists, or a search Kilo can't run, refuses
// one pick (worker/organization-members.mjs); the Page's access is unchanged.
const PICK_REFUSED = ["member_not_found", "member_search_unavailable"];
/** @param {unknown} error */
const accessError = (error) => {
  const err =
    error !== null && typeof error === "object"
      ? /** @type {{ status?: unknown; code?: unknown }} */ (error)
      : null;
  const status = typeof err?.status === "number" ? err.status : -1;
  const code = typeof err?.code === "string" ? err.code : "";
  return (
    [401, 403, 404].includes(status) &&
    !PROOF_REQUIRED.includes(code) &&
    !PICK_REFUSED.includes(code)
  );
};

/**
 * @param {SharingSessionLike} session
 * @returns {boolean}
 */
export function sharingAvailable(session) {
  return (
    session.alive !== false &&
    !!session.identity?.principal &&
    !!session.access?.canRead &&
    !session.authRequired &&
    !session.accessDenied &&
    !session.accessReloadRequired &&
    session.localPage?.registered !== false
  );
}

// One resource per mounted Page session, never a global or persisted ACL cache.
// Closing its popover does not discard verified access or interrupt a mutation.
/**
 * @param {SharingSessionLike} session
 * @param {{
 *   request?: (url: string, options?: RequestInit) => Promise<SharingAccessValue>;
 *   now?: () => number;
 *   freshMs?: number;
 * }} [options]
 */
export function createSharingAccess(
  session,
  { request: send = request, now = monotonicNow, freshMs = SHARING_FRESH_MS } = {},
) {
  const { pageId } = session,
    principal = session.identity?.principal,
    endpoint = `/api/access?page=${encodeURIComponent(pageId)}`;
  /** @type {Set<() => void>} */
  const listeners = new Set();
  /** @type {SharingAccessSnapshot} */
  let snapshot = { value: null, error: null, refreshing: false, busy: null };
  let updatedAt = -Infinity;
  /** @type {{ controller: AbortController; work: Promise<SharingAccessValue | null> } | null} */
  let pending = null;
  let generation = 0;
  let disposed = false;
  const current = () =>
    !disposed &&
    session.pageId === pageId &&
    session.identity?.principal === principal &&
    sharingAvailable(session);
  /** @param {Partial<SharingAccessSnapshot>} patch */
  function publish(patch) {
    snapshot = { ...snapshot, ...patch };
    for (const listener of listeners) listener();
  }
  function invalidate() {
    generation++;
    pending?.controller.abort();
    pending = null;
    updatedAt = -Infinity;
    publish({ value: null, error: null, refreshing: false, busy: null });
  }
  /**
   * @param {RequestInit} options
   * @param {{ busy?: string | null; preserveError?: boolean }} [meta]
   * @returns {Promise<SharingAccessValue | null>}
   */
  function operation(options, { busy = null, preserveError = false } = {}) {
    const revision = ++generation,
      controller = new AbortController(),
      previousError = preserveError ? snapshot.error : null;
    publish({ refreshing: !busy, busy, error: previousError });
    const work = Promise.resolve()
      .then(() => send(endpoint, { ...options, signal: controller.signal }))
      .then((value) => {
        if (!current() || revision !== generation) return null;
        // Owner ledgers are private. A cookie/account change must not install
        // another account's owner response into this session's cache.
        if (value?.access?.canManageAccess && value.owner?.principal !== principal)
          throw Object.assign(Error("Sign in with this Page's original account."), { status: 401 });
        if (value?.access?.canManageAccess && !session.canManageAccess) {
          invalidate();
          return null;
        }
        updatedAt = now();
        publish({ value, error: previousError });
        return value;
      })
      .catch((error) => {
        if (!current() || revision !== generation) return null;
        updatedAt = -Infinity;
        publish({ error, ...(accessError(error) ? { value: null } : {}) });
        throw error;
      })
      .finally(() => {
        if (revision !== generation) return;
        pending = null;
        if (!current()) invalidate();
        else publish({ refreshing: false, busy: null });
      });
    pending = { controller, work };
    return work;
  }
  /**
   * @param {{ force?: boolean; preserveError?: boolean }} [options]
   * @returns {Promise<SharingAccessValue | null>}
   */
  function read({ force = false, preserveError = false } = {}) {
    if (!current()) {
      invalidate();
      return Promise.resolve(null);
    }
    if (pending) return pending.work;
    if (!force && snapshot.value && !snapshot.error && now() - updatedAt < freshMs)
      return Promise.resolve(snapshot.value);
    return operation({}, { preserveError });
  }
  /**
   * @param {Record<string, unknown>} action
   * @param {string} key
   * @returns {Promise<SharingAccessValue | null>}
   */
  async function mutate(action, key) {
    if (!current() || !session.canManageAccess || !snapshot.value?.access?.canManageAccess)
      return null;
    if (snapshot.busy) return null;
    // A GET begun before this write must not overwrite its newer response.
    pending?.controller.abort();
    pending = null;
    updatedAt = -Infinity;
    try {
      return await operation(
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            ...action,
            expected_revision: snapshot.value.access.revision,
            nonce: crypto.randomUUID(),
          }),
        },
        { busy: key },
      );
    } catch (error) {
      const err =
        error !== null && typeof error === "object"
          ? /** @type {{ status?: unknown; code?: unknown }} */ (error)
          : null;
      if (err?.status === 409 && current())
        await read({ force: true, preserveError: true }).catch(() => {});
      // The reloaded ledger carries domainProof or organizationProof, which
      // explains the refusal.
      else if (typeof err?.code === "string" && PROOF_REQUIRED.includes(err.code) && current())
        await read({ force: true }).catch(() => {});
      throw error;
    }
  }
  return {
    getSnapshot: () => snapshot,
    /** @param {() => void} listener */
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    read,
    mutate,
    invalidate,
    activate() {
      disposed = false;
    },
    dispose() {
      disposed = true;
      invalidate();
      listeners.clear();
    },
  };
}
