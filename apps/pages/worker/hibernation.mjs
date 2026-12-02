// @ts-check
import { SESSION_KEYRING_MAX_KEYS } from "@nteract/session";

/**
 * @typedef {import("../types/pages.d.ts").PagesIdentity} PagesIdentity
 * @typedef {import("../types/pages.d.ts").PagesCompactIdentity} PagesCompactIdentity
 * @typedef {import("../types/pages.d.ts").PagesSessionCheck} PagesSessionCheck
 * @typedef {import("../types/pages.d.ts").PagesUsageState} PagesUsageState
 * @typedef {import("../types/pages.d.ts").PagesSocketAttachment} PagesSocketAttachment
 */

/**
 * Durable Object WebSocket hibernation attachment codec and unified alarm
 * scheduler for a Page host.
 *
 * Cloudflare Durable Objects cap `ws.serializeAttachment` at 2,048 bytes and
 * persist attachments in DO storage, so attachments carry ONLY non-secret
 * policy and bookkeeping state (never raw session cookies, bearer tokens, or
 * email proofs) and stay strictly under `ATTACHMENT_MAX_BYTES`. Only browser
 * OIDC sessions with derived `{ kid, id }` lookup entries hibernate; non-OIDC
 * sockets and attachments that don't fit when accepted stay on the resident
 * fallback path.
 *
 * A socket joins the Page's document, its comments, its sources and one
 * document per view, up to `MAX_VIEWS`: 13 ids at most at a time, about 450
 * bytes. A version 1 attachment carries them in `joined`. With a large
 * identity they don't fit; reserving room for them at accept would send those
 * identities to the resident path. Instead, once they no longer fit, the host
 * keeps them in its storage under `socketJoinedKey(senderId)` and writes a
 * version 2 attachment, which names none, so the socket keeps hibernating. A
 * build that knows only version 1 closes such a socket on wake, which is the
 * safe outcome: it can't restore the socket's subscriptions.
 */

export const ATTACHMENT_VERSION = 1;
export const ATTACHMENT_JOINED_STORED_VERSION = 2;
export const ATTACHMENT_MAX_BYTES = 1_900;
export const OIDC_REAUTH_MS = 60_000;
/** A sanity bound on one socket's stored join list. A Page serves at most 13
 * documents at a time, but `joined` never shrinks while the socket is open, so
 * views deleted and created during a long session add ids. A longer list is
 * read as malformed, and the socket reconnects on wake. */
export const MAX_STORED_JOINED = 1_024;

/** Page host key of the documents a version 2 socket joined. Normative in the
 * Page Durable Object while the socket is open; deleted when it closes. A list
 * whose close the host never saw is swept on the next cold wake that restores
 * sockets, and otherwise stays until `forgetContent()`: a few hundred bytes of
 * document ids, nothing else. */
export const SOCKET_JOINED_PREFIX = "host/socket-joined/";
/** @param {string} senderId */
export const socketJoinedKey = (senderId) => `${SOCKET_JOINED_PREFIX}${senderId}`;

/** The document ids stored under `socketJoinedKey`, or `null` when the value is
 * missing or not a list of at most `MAX_STORED_JOINED` non-empty strings.
 * @param {unknown} value
 * @returns {string[] | null}
 */
export function parseStoredJoined(value) {
  if (!Array.isArray(value) || value.length > MAX_STORED_JOINED) return null;
  if (!value.every((id) => typeof id === "string" && id.length > 0)) return null;
  return [...new Set(value)];
}

const encoder = new TextEncoder();

/** Strip proof/cookie/provenance fields from an admitted identity, keeping only
 * the fields `DocumentPolicy`, `principalOf`, `organizationLeases`, and usage
 * logging need after hibernation wake (including `namespace` on domain and
 * organization leases).
 * @param {PagesIdentity | null | undefined} identity
 * @returns {PagesCompactIdentity | null}
 */
export function compactIdentity(identity) {
  if (!identity || typeof identity !== "object") return null;
  const domainAccess =
    identity.domainAccess && typeof identity.domainAccess === "object"
      ? {
          domain: identity.domainAccess.domain,
          ...(identity.domainAccess.namespace && { namespace: identity.domainAccess.namespace }),
          expiresAt: identity.domainAccess.expiresAt,
        }
      : undefined;
  const organizations = Array.isArray(identity.organizations)
    ? identity.organizations.map((org) => ({
        id: org.id,
        ...(org.role && { role: org.role }),
        ...(org.namespace && { namespace: org.namespace }),
        expiresAt: org.expiresAt,
      }))
    : undefined;
  return {
    principal: identity.principal,
    displayName: identity.displayName,
    namespace: identity.namespace,
    credentialKind: identity.credentialKind,
    driver: identity.driver,
    ...(identity.agent && { agent: identity.agent }),
    ...(identity.session && { session: identity.session }),
    canWrite: identity.canWrite === true,
    expiresAt: identity.expiresAt,
    ...(domainAccess && { domainAccess }),
    ...(organizations?.length && { organizations }),
  };
}

/** Build a size-checked JSON-safe attachment object for `ws.serializeAttachment`,
 * or `null` if `sessionCheck` is absent or the payload exceeds `ATTACHMENT_MAX_BYTES`.
 * With `joinedStored`, it is a version 2 attachment: `joined` is ignored and
 * written empty, because the host keeps the list under `socketJoinedKey`.
 * @param {{
 *   senderId?: string;
 *   started: number;
 *   expiresAt?: number;
 *   reauthAt?: number;
 *   projectBound?: boolean;
 *   joined?: Iterable<string>;
 *   joinedStored?: boolean;
 *   features?: Iterable<string>;
 *   formats?: unknown[];
 *   access?: { role: string; [key: string]: unknown } | null;
 *   identity?: PagesIdentity | null;
 *   sessionCheck?: PagesSessionCheck | null;
 *   usageState?: PagesUsageState;
 *   pageId?: string | null;
 * }} input
 * @returns {PagesSocketAttachment | null}
 */
export function encodeSocketAttachment({
  senderId,
  started,
  expiresAt,
  reauthAt,
  projectBound,
  joined,
  joinedStored = false,
  features,
  formats,
  access,
  identity,
  sessionCheck,
  usageState,
  pageId,
}) {
  const compact = compactIdentity(identity);
  if (!compact || !senderId || !access || !sessionCheck) return null;
  /** @type {PagesSocketAttachment} */
  const attachment = {
    v: joinedStored ? ATTACHMENT_JOINED_STORED_VERSION : ATTACHMENT_VERSION,
    senderId,
    started,
    ...(Number.isFinite(expiresAt) && { expiresAt }),
    ...(Number.isFinite(reauthAt) && { reauthAt }),
    ...(projectBound && { projectBound: true }),
    joined: joinedStored ? [] : [...new Set(joined ?? [])],
    features: [...(features ?? [])],
    ...(Array.isArray(formats) && { formats }),
    access,
    identity: compact,
    sessionCheck,
    ...(usageState && { usageState }),
    ...(pageId && { pageId }),
  };
  const bytes = encoder.encode(JSON.stringify(attachment)).byteLength;
  if (bytes > ATTACHMENT_MAX_BYTES) return null;
  return attachment;
}

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isRecord(value) {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

/**
 * @param {unknown} entry
 * @returns {entry is { kid: string; id: string }}
 */
function isSessionCheckEntry(entry) {
  return Boolean(
    isRecord(entry) &&
    typeof entry.kid === "string" &&
    entry.kid.length > 0 &&
    typeof entry.id === "string" &&
    entry.id.length > 0,
  );
}

/** Validate a value returned by `ws.deserializeAttachment()`. Returns `null` if
 * missing, from an unknown version, or structurally invalid. A version 2
 * attachment parses with `joinedStored: true` and an empty `joined`; the host
 * reads the list from its storage.
 * @param {unknown} rawValue
 * @returns {PagesSocketAttachment | null}
 */
export function parseSocketAttachment(rawValue) {
  if (!isRecord(rawValue)) return null;
  const v = rawValue.v;
  if (v !== ATTACHMENT_VERSION && v !== ATTACHMENT_JOINED_STORED_VERSION) return null;
  const joinedStored = v === ATTACHMENT_JOINED_STORED_VERSION;
  if (typeof rawValue.senderId !== "string" || !rawValue.senderId) return null;
  const rawIdentity = rawValue.identity;
  if (!isRecord(rawIdentity) || typeof rawIdentity.principal !== "string" || !rawIdentity.principal)
    return null;
  const rawAccess = rawValue.access;
  if (!isRecord(rawAccess) || typeof rawAccess.role !== "string") return null;
  if (!Array.isArray(rawValue.joined) || !Array.isArray(rawValue.features)) return null;
  const rawSessionCheck = rawValue.sessionCheck;
  const sessionCheck =
    isRecord(rawSessionCheck) &&
    Array.isArray(rawSessionCheck.entries) &&
    rawSessionCheck.entries.length >= 1 &&
    rawSessionCheck.entries.length <= SESSION_KEYRING_MAX_KEYS &&
    rawSessionCheck.entries.every(isSessionCheckEntry) &&
    typeof rawSessionCheck.origin === "string" &&
    rawSessionCheck.origin.length > 0
      ? {
          entries: rawSessionCheck.entries.map((entry) => ({
            kid: entry.kid,
            id: entry.id,
          })),
          origin: rawSessionCheck.origin,
        }
      : null;
  if (!sessionCheck) return null;
  const rawUsageState = rawValue.usageState;
  /** @type {PagesUsageState} */
  const usageState =
    isRecord(rawUsageState) && typeof rawUsageState.name === "string"
      ? /** @type {PagesUsageState} */ (rawUsageState)
      : { name: "closed" };
  return {
    v,
    senderId: rawValue.senderId,
    started:
      typeof rawValue.started === "number" && Number.isSafeInteger(rawValue.started)
        ? rawValue.started
        : Date.now(),
    expiresAt:
      typeof rawValue.expiresAt === "number" && Number.isFinite(rawValue.expiresAt)
        ? rawValue.expiresAt
        : undefined,
    reauthAt:
      typeof rawValue.reauthAt === "number" && Number.isFinite(rawValue.reauthAt)
        ? rawValue.reauthAt
        : undefined,
    projectBound: rawValue.projectBound === true,
    joined: joinedStored
      ? []
      : rawValue.joined.filter(/** @returns {id is string} */ (id) => typeof id === "string"),
    joinedStored,
    features: rawValue.features.filter(/** @returns {f is string} */ (f) => typeof f === "string"),
    formats: Array.isArray(rawValue.formats) ? rawValue.formats : undefined,
    access: /** @type {{ role: string; [key: string]: unknown }} */ (rawAccess),
    identity: /** @type {PagesCompactIdentity} */ (
      Object.freeze({
        ...rawIdentity,
        ...(isRecord(rawIdentity.domainAccess) && {
          domainAccess: Object.freeze({ ...rawIdentity.domainAccess }),
        }),
        ...(Array.isArray(rawIdentity.organizations) && {
          organizations: Object.freeze(
            rawIdentity.organizations.map((org) =>
              Object.freeze({ ...(isRecord(org) ? org : {}) }),
            ),
          ),
        }),
      })
    ),
    sessionCheck,
    usageState,
    pageId: typeof rawValue.pageId === "string" ? rawValue.pageId : null,
  };
}

/**
 * Pure earliest-wake calculation for a Page Durable Object's single alarm slot.
 * Considers:
 * - Browser dwell (`usageState.nextAt` for `page.read` / `page.visit`)
 * - Periodic OIDC session and organization re-checks (`reauthAt`)
 * - Fail-closed lease/credential deadlines (`expiresAt`)
 * - Armed Project safety-net lease renewals (`projectLeaseState.at`)
 * Returns `null` when nothing needs a future wake (the host deletes its alarm).
 * @param {{
 *   sockets?: Array<{
 *     closed?: boolean;
 *     driver?: string;
 *     usageState?: PagesUsageState | null;
 *     reauthAt?: number;
 *     expiresAt?: number;
 *   }>;
 *   projectLeaseState?: { name?: string; at?: number } | null;
 *   now: number;
 * }} input
 * @returns {number | null}
 */
export function nextAlarmAt({ sockets = [], projectLeaseState = null, now }) {
  let earliest = Infinity;
  /** @param {number | undefined} at */
  const consider = (at) => {
    if (typeof at === "number" && Number.isFinite(at) && at < earliest) earliest = at;
  };
  for (const socket of sockets) {
    if (socket.closed) continue;
    if (
      socket.driver === "Browser" &&
      socket.usageState?.name === "open" &&
      Number.isFinite(socket.usageState.nextAt)
    )
      consider(socket.usageState.nextAt);
    consider(socket.reauthAt);
    consider(socket.expiresAt);
  }
  if (projectLeaseState?.name === "armed") consider(projectLeaseState.at);
  if (!Number.isFinite(earliest)) return null;
  return Math.max(now, earliest);
}
