// @ts-check
import * as A from "@automerge/automerge";
import { cbor } from "../shared/cbor.mjs";
import { WRITTEN_FORMATS } from "../model/document-types.mjs";
import { BACKEND_LIMITS, assertStoredSize } from "../model/limits.mjs";
import { BUILD_FEATURES, missingFeatures, schemaUnsupported } from "../model/schema-features.mjs";
import { HostRepo, hostTreeOf } from "../sync/host-handle.mjs";
import { Refusal, SyncHost } from "../sync/host.mjs";
import { socketTransport } from "../sync/wire.mjs";
import {
  admissionCloseCode,
  admissionCloseReason,
  admissionCode,
  logAdmissionDenied,
  withAdmissionReason,
} from "./admission-reasons.mjs";
import { PAGE_FAMILY_MODULES, modulesByKind } from "./document-modules.mjs";
import { ROUNDS_EMPTY, roundsStep } from "./plain-sync-log.mjs";
import { PermissionDenied, leaseExpiryError } from "./policy.mjs";

/**
 * @typedef {import("../types/pages.d.ts").PagesDurableObjectStorage} PagesDurableObjectStorage
 * @typedef {import("../types/pages.d.ts").PagesCompactIdentity} PagesCompactIdentity
 * @typedef {import("../sync/host.mjs").HostAutomergeDoc} HostAutomergeDoc
 * @typedef {import("../sync/host.mjs").HostConnection} HostConnection
 * @typedef {import("../sync/host.mjs").HostDocument} HostDocument
 * @typedef {import("../sync/host.mjs").AdmissionActor} AdmissionActor
 * @typedef {import("../sync/host.mjs").ActorClaim} ActorClaim
 * @typedef {import("../sync/host.mjs").SyncRoundMetrics} SyncRoundMetrics
 * @typedef {import("../sync/wire.mjs").WireSocket} WireSocket
 * @typedef {import("../sync/wire.mjs").WireTransport} WireTransport
 * @typedef {import("./access.mjs").PageAccessProjection} PageAccessProjection
 * @typedef {import("./document-modules.mjs").DocumentModule} DocumentModule
 * @typedef {import("./document-modules.mjs").DocumentModuleHost} DocumentModuleHost
 * @typedef {import("./policy.mjs").DocumentPolicy} DocumentPolicy
 * @typedef {import("./plain-sync-log.mjs").RoundsState} RoundsState
 * @typedef {import("./plain-sync-log.mjs").RoundsEvent} RoundsEvent
 * @typedef {{
 *   generation: number | string;
 *   role: string;
 *   canWrite: boolean;
 *   canComment: boolean;
 *   trashed: boolean;
 * }} ConnectionAccessShape
 * @typedef {Map<string, { count: number; refusal: Refusal; doc: HostDocument }>} RefusalMap
 * @typedef {HostConnection & {
 *   identity?: Partial<PagesCompactIdentity>;
 *   access?: ConnectionAccessShape;
 *   rounds?: RoundsState;
 *   refusals?: RefusalMap;
 *   released?: boolean;
 * }} PlainConnection
 */

// The Page host's sync: plain Automerge sync, `recordStorage: "automerge"`.
// Browsers connect to a SyncHost (sync/host.mjs). The
// HostRepo facade gives worker code handles over that same live document.
// Trusted edits and durability barriers use SyncHost's admission queue.
// History and actor claims live in the Page's own storage under `plain/`.
//
// Access comes from DocumentPolicy.account(identity): the ACL, trash,
// recovery and credential rules, checked on every frame and every delivery.
//
// A document is served under a kind, and every type-specific answer comes
// from that kind's module (document-modules.mjs): the write access a browser
// needs and whether a write without it is stripped or refused, the feature
// stamps that gate a write, admission of its changes, what a refusal leaves
// behind, and whether it carries the Page's host messages. A document whose
// kind has no module is served for reading and refuses every write.
//
// A browser connection reads a document only when it declared the
// document's type at the format this build writes. The Page's host refuses
// a socket that lacks a member type (index.mjs requireReadableDocuments), so
// this decides only for a type a Page may hold, such as `pages.sources`: a
// client that doesn't read it still syncs the Page and its comments.

const PREFIX = "plain/";
const BLOCKED = "host/comments-blocked/";
export const HOST_SENDER_ID = "pages-host";
const PUT_KEYS = 128;

/** SyncHost byte store over Durable Object storage, under `plain/`. */
export class PlainByteStore {
  /** @param {PagesDurableObjectStorage} storage */
  constructor(storage) {
    this.storage = storage;
  }
  /**
   * @param {string} key
   * @returns {Promise<Uint8Array<ArrayBuffer> | undefined>}
   */
  async load(key) {
    const value = await this.storage.get(PREFIX + key);
    return value === undefined
      ? undefined
      : new Uint8Array(/** @type {Uint8Array | ArrayBuffer} */ (value));
  }
  /** One put per 128 keys, in order. DocStore puts its manifest last, so a
   * split write never commits a manifest before the objects it names.
   * @param {Array<readonly [string, Uint8Array]>} entries
   */
  async saveMany(entries) {
    for (const [key, value] of entries) assertStoredSize(PREFIX + key, value.byteLength);
    for (let i = 0; i < entries.length; i += PUT_KEYS)
      await this.storage.put(
        Object.fromEntries(
          entries.slice(i, i + PUT_KEYS).map(([k, v]) => [PREFIX + k, new Uint8Array(v)]),
        ),
      );
  }
  /** @param {string} key */
  async remove(key) {
    await this.storage.delete(PREFIX + key);
  }
  /**
   * @param {string} prefix
   * @returns {Promise<string[]>}
   */
  async list(prefix) {
    /** @type {string[]} */
    const result = [];
    /** @type {string | undefined} */
    let startAfter;
    do {
      const page = await this.storage.list({
        prefix: PREFIX + prefix,
        limit: 256,
        ...(startAfter && { startAfter }),
      });
      result.push(...[...page.keys()].map((key) => key.slice(PREFIX.length)));
      startAfter = page.size === 256 ? [...page.keys()].at(-1) : undefined;
    } while (startAfter);
    return result;
  }
}

/** @param {string} reason */
export const transportReason = (reason) =>
  reason === "frame_too_large" ? "native_frame_too_large" : "native_frame_unsupported";

/** The parts of pageAccess a live connection depends on.
 * @param {PageAccessProjection} access
 * @returns {ConnectionAccessShape}
 */
const accessShape = (access) => ({
  generation: access.generation,
  role: access.role,
  canWrite: access.canWrite,
  canComment: access.canComment,
  trashed: !!access.trashed,
});

/**
 * @param {ConnectionAccessShape} next
 * @param {ConnectionAccessShape} current
 * @returns {boolean}
 */
const accessChanged = (next, current) =>
  next.generation !== current.generation ||
  next.role !== current.role ||
  next.canWrite !== current.canWrite ||
  next.canComment !== current.canComment ||
  next.trashed !== current.trashed;

/** Delete every key plain sync stores for a Page: history, orphaned parts,
 * actor claims and comment blocks. Idempotent.
 * @param {PagesDurableObjectStorage} storage
 */
async function clearPlainStorage(storage) {
  await clearPrefixes(storage, [PREFIX, BLOCKED]);
}

/** Delete every key under each prefix, 128 at a time. Idempotent.
 * @param {PagesDurableObjectStorage} storage
 * @param {readonly string[]} prefixes
 */
export async function clearPrefixes(storage, prefixes) {
  for (const prefix of prefixes) {
    /** @type {string[]} */
    let keys;
    do {
      keys = [...(await storage.list({ prefix, limit: 128 })).keys()];
      if (keys.length) await storage.delete(keys);
    } while (keys.length === 128);
  }
}

export const treeOf = hostTreeOf;

const SENDER_ID = /^b-[0-9a-f-]{36}$/;

/**
 * The presence id for a new browser socket, and the open connection it
 * replaces. A tab keeps its `sender` across reconnects, so a socket that asks
 * for an id held by the same principal and driver is that tab reconnecting,
 * usually after its old socket died without the close reaching the host: the
 * new socket takes the id and the old one is replaced. A missing, malformed or foreign-held id is
 * replaced by a fresh one; ids are visible to every reader, so only the
 * holder's own principal and driver can claim one.
 * @template {{ trusted?: boolean; closed?: boolean; senderId?: string; principal?: string; driver?: string }} TConn
 * @param {readonly TConn[]} connections
 * @param {Partial<PagesCompactIdentity>} identity
 * @param {unknown} requested
 * @param {() => string} mint
 * @returns {{ senderId: string; replaces: TConn | null }}
 */
export function plainSender(connections, identity, requested, mint) {
  if (typeof requested !== "string" || !SENDER_ID.test(requested))
    return { senderId: mint(), replaces: null };
  const holder = connections.find(
    (conn) => !conn.trusted && !conn.closed && conn.senderId === requested,
  );
  if (!holder) return { senderId: requested, replaces: null };
  if (holder.principal === identity.principal && holder.driver === identity.driver)
    return { senderId: requested, replaces: holder };
  return { senderId: mint(), replaces: null };
}

/** The close for a connection a newer socket from the same tab replaced. */
export function plainSessionReplaced() {
  return withAdmissionReason(
    new PermissionDenied("This tab connected again on another socket", "plain_session_replaced"),
    "plain_session_replaced",
  );
}

/** The close a refused connection gets, from an admission error.
 * @param {Error & { status?: number; code?: string }} error
 * @param {string} [code]
 * @returns {Refusal & { close: { code: number; reason: string } }}
 */
function refusalFrom(error, code = admissionCode(error)) {
  return /** @type {Refusal & { close: { code: number; reason: string } }} */ (
    new Refusal(code, error.message, {
      fatal: true,
      close: { code: admissionCloseCode(error), reason: admissionCloseReason(error) },
    })
  );
}

/** The refusal for a write to a document whose kind has no module. Not
 * fatal: the connection's other documents keep syncing.
 * @param {HostDocument} doc
 */
const noModule = (doc) =>
  new Refusal("request_rejected", `This host has no type module for ${doc.kind} documents`);

/** The refusal for a browser write a module refuses rather than strips
 * (`deniedWrites: "refuse"`). Not fatal, and it blocks no one.
 * @param {HostDocument} doc
 */
const hostOnly = (doc) =>
  new Refusal("request_rejected", `Only the Page's host writes its ${doc.kind} document`);

export class PlainSync {
  /**
   * `policy` is the Page's DocumentPolicy. `modules` are the type modules
   * of the documents this host serves; a Page's host serves the Page family.
   * `pageFeatures()` is the Page's schema stamp, which gates a write to every
   * document. `onActors(delta)` publishes actor profiles and attested
   * changes. `onJoined(conn, doc)` reports a browser joining a document that
   * carries the Page's host messages, and `onWrite(conn, doc)` a browser
   * write admitted to any document.
   *
   * Reporting: `onRefused(conn, refusal, { doc, repeats })` for a refused
   * frame; a browser connection reports each reason once at once, and its
   * repeats once when the closed connection has nothing left running, so a
   * refusal for a frame still in flight at close is counted too. `onRounds(conn, summary)` reports a browser
   * connection's sync-round latency (plain-sync-log.mjs roundsStep).
   * `onCompactionFailed(doc, error)` reports a compaction that failed after
   * its frame was stored and acked.
   * @param {{
   *   storage: PagesDurableObjectStorage;
   *   policy: DocumentPolicy;
   *   modules?: readonly Readonly<DocumentModule>[];
   *   now?: () => number;
   *   pageFeatures?: () => string[];
   *   onRefused?: (conn: PlainConnection, refusal: Refusal, info: { doc: HostDocument; repeats: number }) => void;
   *   onRounds?: (conn: PlainConnection, summary: unknown) => void;
   *   onCompactionFailed?: (doc: HostDocument, error: unknown, attempt: { failures: number }) => void;
   *   onActors?: (delta: {
   *     actorProfiles: Record<string, { principal: string; displayName?: string; driver?: string }>;
   *     attestedChanges: Record<string, string>;
   *   }) => void;
   *   onJoined?: (conn: PlainConnection, doc: HostDocument, hostMessages: boolean) => void;
   *   onWrite?: (conn: PlainConnection, doc: HostDocument) => void;
   * }} options
   */
  constructor({
    storage,
    policy,
    modules = PAGE_FAMILY_MODULES,
    now = Date.now,
    pageFeatures = () => [],
    onRefused = () => {},
    onRounds = () => {},
    onCompactionFailed = () => {},
    onActors = () => {},
    onJoined = () => {},
    onWrite = () => {},
  }) {
    this.storage = storage;
    this.modules = modulesByKind(modules);
    this.pageFeatures = pageFeatures;
    this.policy = policy;
    this.now = now;
    this.onRefused = onRefused;
    this.onRounds = onRounds;
    this.onActors = onActors;
    this.onWrite = onWrite;
    /** @type {Set<string>} */
    this.blocked = new Set();
    /** @type {Map<string, string>} */
    this.recent = new Map();
    /** @type {string | undefined} */
    this.hostActorPrefix = undefined;
    /** @type {HostRepo | undefined} */
    this.repo = undefined;
    // What a module's hooks may act on.
    /** @type {DocumentModuleHost} */
    const family = {
      isBlocked: (principal) => this.blocked.has(principal),
      block: (principal, code) => this.#block(principal, code),
    };
    this.host = new SyncHost({
      bytes: new PlainByteStore(storage),
      hostId: HOST_SENDER_ID,
      now,
      policy: {
        denied: (conn, at) => this.#denied(conn, at),
        canRead: (conn, doc) => this.#canRead(conn, doc),
        canWrite: (conn, doc) => this.#canWrite(conn, doc),
        admit: async (conn, doc, live, fresh, preview, actorPrincipal) => {
          const module = this.#moduleOf(doc);
          if (!module) throw noModule(doc);
          // The role gate passed a write this module refuses instead of
          // stripping (#canWrite).
          if (module.deniedWrites === "refuse" && !this.#mayWrite(conn, module))
            throw hostOnly(doc);
          this.#gate(conn, module, doc, live, fresh);
          if (!module.admit) throw hostOnly(doc);
          return module.admit(conn, doc, live, fresh, preview, actorPrincipal, family);
        },
        admitTrusted: (doc, live, fresh, preview, _context, conn, origin) => {
          if (!conn.trusted || !["mutate", "replay", "retry", "bridge"].includes(origin))
            throw new Refusal("request_rejected", "Invalid trusted admission context");
          // Host writers support BUILD_FEATURES, not a browser's advertised set.
          // Keep the history cap, and refuse unknown stored schema features so
          // an older host cannot edit a newer document blindly.
          // Already-admitted relays have no fresh bytes and never reach this
          // gate.
          const module = this.#moduleOf(doc);
          if (!module) throw noModule(doc);
          this.#gate({ features: BUILD_FEATURES }, module, doc, live, fresh);
          return preview;
        },
        admitted: (conn, doc, fresh, claims) => this.#admitted(conn, doc, fresh, claims),
        joined: (conn, doc) => {
          if (!conn.trusted) onJoined(conn, doc, Boolean(this.#moduleOf(doc)?.hostMessages));
        },
        refused: (conn, doc, refusal) => this.#refused(conn, doc, refusal, family),
        synced: (conn, _doc, round) => {
          if (!conn.trusted) this.#rounds(conn, { type: "round", ...round });
        },
        compactionFailed: (doc, error, attempt) => onCompactionFailed(doc, error, attempt),
        released: (conn) => this.#released(conn),
      },
    });
  }

  /** Load claims and blocks, serve `documentIds`, and expose the host handles.
   * @param {Array<readonly [string, string]>} documentIds
   * @param {{ deleted?: boolean }} [options]
   */
  async load(documentIds, { deleted = false } = {}) {
    const bytes = new PlainByteStore(this.storage);
    const savedPrefix = await bytes.load("host-actor-prefix");
    this.hostActorPrefix = savedPrefix
      ? /** @type {string} */ (cbor.decode(savedPrefix))
      : deleted
        ? undefined
        : Array.from(crypto.getRandomValues(new Uint8Array(8)), (byte) =>
            byte.toString(16).padStart(2, "0"),
          ).join("");
    if (!savedPrefix && !deleted)
      await bytes.saveMany([["host-actor-prefix", cbor.encode(this.hostActorPrefix)]]);
    this.host.hostActorPrefix = this.hostActorPrefix;
    await this.host.load();
    for (const key of (await this.storage.list({ prefix: BLOCKED })).keys())
      this.blocked.add(key.slice(BLOCKED.length));
    this.repo = new HostRepo(this.host);
    for (const [documentId, kind] of documentIds) this.serve(documentId, kind);
    return this;
  }

  /**
   * @param {string} documentId
   * @param {string} kind
   */
  serve(documentId, kind) {
    this.host.register(treeOf(documentId), kind);
  }

  /** Every admitted host edit to `documentIds` is stored.
   * @param {string[]} documentIds
   */
  async flush(documentIds) {
    await this.repo?.flush(documentIds);
  }

  /** Whether this host's storage holds history for `documentId`, whether or
   * not it serves it.
   * @param {string} documentId
   */
  async stored(documentId) {
    return !!(await this.host.store.open(treeOf(documentId)));
  }

  /** SyncHost.settled for `documentId`: the frames handed over so far are
   * applied or refused.
   * @param {string} documentId
   */
  settled(documentId) {
    return this.host.settled(treeOf(documentId));
  }

  /** Durable heads of a document, from its stored manifest.
   * @param {string} documentId
   */
  durableHeads(documentId) {
    return this.host.durableHeads(treeOf(documentId));
  }

  /** plainSender over this host's connections.
   * @param {Partial<PagesCompactIdentity>} identity
   * @param {unknown} requested
   * @param {() => string} [mint]
   */
  sender(identity, requested, mint = () => `b-${crypto.randomUUID()}`) {
    return plainSender(this.host.connections(), identity, requested, mint);
  }

  /** Accept an authenticated browser socket. Returns the connection.
   * `formats` are the `{ type, format }` pairs the client reads; a
   * connection without them reads every served document. When `transport` is
   * provided (hibernatable WebSocket), it is used directly instead of
   * wrapping `socket` with event listeners.
   * @param {WireSocket} socket
   * @param {Partial<PagesCompactIdentity>} identity
   * @param {{
   *   features?: string[];
   *   formats?: ReadonlyArray<{ type: string; format: number }>;
   *   senderId?: string;
   *   transport?: WireTransport;
   * }} [options]
   * @returns {PlainConnection}
   */
  accept(socket, identity, { features = [], formats, senderId, transport } = {}) {
    const wireTransport =
      transport ??
      socketTransport(socket, {
        onRejected: (/** @type {string} */ reason) =>
          logAdmissionDenied(
            withAdmissionReason(
              Object.assign(new Error("Unsupported sync frame"), { status: 400 }),
              transportReason(reason),
            ),
            { stage: "native", identity },
          ),
      });
    const access = this.policy.account(identity);
    const conn = this.host.accept(wireTransport, {
      identity,
      principal: identity.principal,
      displayName: identity.displayName,
      driver: identity.driver,
      senderId,
      features,
      formats,
      access: accessShape(access),
      role: access.role,
      expiresAt: this.policy.leaseExpiresAt(identity) ?? undefined,
      rounds: ROUNDS_EMPTY,
      refusals: new Map(),
    });
    return conn;
  }

  /** Restore a hibernated socket after Durable Object wake. Keeps the
   * admission-time `access` and `expiresAt` until `extendLeases()` or an
   * alarm check updates or closes it, and rejoins previously synced docs.
   * @param {WireTransport} transport
   * @param {{
   *   identity: Partial<PagesCompactIdentity>;
   *   senderId: string;
   *   features?: string[];
   *   formats?: ReadonlyArray<{ type: string; format: number }>;
   *   access: ConnectionAccessShape;
   *   expiresAt?: number;
   *   joined?: string[];
   * }} options
   * @returns {PlainConnection}
   */
  rehydrate(
    transport,
    { identity, senderId, features = [], formats, access, expiresAt, joined = [] },
  ) {
    const conn = this.host.accept(transport, {
      identity,
      principal: identity.principal,
      displayName: identity.displayName,
      driver: identity.driver,
      senderId,
      features,
      formats,
      access,
      role: access.role,
      expiresAt,
      rounds: ROUNDS_EMPTY,
      refusals: new Map(),
    });
    this.host.rejoin(conn, joined);
    return conn;
  }

  /**
   * @param {PlainConnection} conn
   * @param {RoundsEvent} event
   */
  #rounds(conn, event) {
    const { state, emit } = roundsStep(conn.rounds ?? ROUNDS_EMPTY, event);
    conn.rounds = state;
    if (emit) this.onRounds(conn, emit);
  }

  /** A closed browser connection with nothing left running: its last rounds
   * and repeated refusals.
   * @param {PlainConnection} conn
   */
  #released(conn) {
    conn.released = true;
    this.#rounds(conn, { type: "close" });
    if (conn.refusals) {
      for (const { count, refusal, doc } of conn.refusals.values())
        if (count > 1) this.onRefused(conn, refusal, { doc, repeats: count - 1 });
      conn.refusals.clear();
    }
  }

  /**
   * A successful credential renewal. Access must be unchanged. An API key's
   * lease moves to the renewed credential's deadline; OIDC keeps its original
   * absolute deadline.
   * @param {PlainConnection} conn
   * @param {Partial<PagesCompactIdentity>} renewed
   */
  renew(conn, renewed) {
    const access = accessShape(this.policy.account(renewed));
    if (!conn.access || accessChanged(access, conn.access))
      throw new PermissionDenied("Page access changed during renewal", "native_access_changed");
    if (conn.identity?.credentialKind === "api-key") {
      conn.identity = renewed;
      conn.expiresAt = this.policy.leaseExpiresAt(renewed) ?? undefined;
    }
  }

  /** Re-check every browser connection now (after an ACL change). */
  refresh() {
    const now = this.now();
    for (const conn of this.host.connections()) {
      const denied = !conn.trusted && this.#denied(conn, now);
      if (denied) conn.transport.close(denied.close.code, denied.close.reason);
    }
  }

  /** Re-evaluate every browser connection after a Project access refresh.
   * Already-expired sockets fail closed; connections whose access changed
   * close with `access_changed`; unchanged connections advance their lease
   * deadline so the host's alarm (hibernating) or socket timer (resident)
   * enforces the refreshed bound. */
  extendLeases() {
    const now = this.now();
    let extended = 0;
    let closed = 0;
    for (const rawConn of this.host.connections()) {
      /** @type {PlainConnection} */
      const conn = rawConn;
      if (conn.trusted || conn.closed) continue;
      if (typeof conn.expiresAt === "number" && conn.expiresAt <= now) {
        const denied = refusalFrom(leaseExpiryError(conn.identity ?? {}, conn.expiresAt));
        conn.transport.close(denied.close.code, denied.close.reason);
        closed++;
        continue;
      }
      /** @type {ConnectionAccessShape | null} */
      let access;
      try {
        access = accessShape(this.policy.account(conn.identity));
      } catch {
        access = null;
      }
      if (!access || !conn.access || accessChanged(access, conn.access)) {
        const denied = refusalFrom(
          new PermissionDenied("Page access changed during connection", "native_access_changed"),
        );
        conn.transport.close(denied.close.code, denied.close.reason);
        closed++;
        continue;
      }
      /** @type {number | null} */
      let nextDeadline;
      try {
        nextDeadline = this.policy.leaseExpiresAt(conn.identity);
      } catch {
        const denied = refusalFrom(
          new PermissionDenied("Page access changed during connection", "native_access_changed"),
        );
        conn.transport.close(denied.close.code, denied.close.reason);
        closed++;
        continue;
      }
      if (typeof nextDeadline !== "number" || nextDeadline <= now) {
        const denied = refusalFrom(leaseExpiryError(conn.identity ?? {}, nextDeadline ?? 0));
        conn.transport.close(denied.close.code, denied.close.reason);
        closed++;
        continue;
      }
      if (nextDeadline !== conn.expiresAt) {
        conn.expiresAt = nextDeadline;
        extended++;
      }
    }
    return { extended, closed };
  }

  /** `senderId → profile` for connected browsers, for presence labels. */
  profiles() {
    const now = this.now();
    /** @type {Record<string, { principal?: string; displayName?: string; driver?: string }>} */
    const result = {};
    for (const conn of this.host.connections())
      if (!conn.trusted && !conn.closed && !this.#denied(conn, now) && conn.senderId)
        result[conn.senderId] = {
          principal: conn.principal,
          displayName: conn.displayName,
          driver: conn.driver,
        };
    return result;
  }

  /** The stored claim on `actor`, or undefined.
   * @param {string} actor
   */
  claim(actor) {
    return this.host.actor(actor);
  }

  /** Claimed actors and recently attested change hashes. */
  actorSnapshot() {
    /** @type {Record<string, { principal: string; displayName?: string; driver?: string }>} */
    const actorProfiles = {};
    for (const [actor, claim] of this.host.actors())
      if (typeof claim.principal === "string")
        actorProfiles[actor] = {
          principal: claim.principal,
          displayName: claim.displayName,
          driver: claim.driver,
        };
    return { actorProfiles, attestedChanges: Object.fromEntries(this.recent) };
  }

  /**
   * Purge: wait for the host's queued writes on `documentIds`, then delete
   * every key this mode stores for the Page (history, orphaned parts, actor
   * claims, comment blocks). Each delete is idempotent, so a retry after a
   * crash or a failed delete finishes the job.
   * @param {readonly string[]} documentIds
   */
  async forget(documentIds) {
    for (const documentId of documentIds) await this.host.durableHeads(treeOf(documentId));
    await clearPlainStorage(this.storage);
    this.blocked.clear();
  }

  /** Re-evaluate a hibernated connection against refreshed identity leases
   * (e.g. updated organization memberships on alarm). Closes with
   * `access_changed` if the effective role/grant changed; otherwise updates
   * `conn.identity` and `conn.expiresAt`.
   * @param {PlainConnection} conn
   * @param {Partial<PagesCompactIdentity>} nextIdentity
   */
  refreshIdentity(conn, nextIdentity) {
    if (conn.trusted || conn.closed) return false;
    const now = this.now();
    /** @type {ConnectionAccessShape | null} */
    let access;
    try {
      access = accessShape(this.policy.account(nextIdentity));
    } catch {
      access = null;
    }
    if (!access || !conn.access || accessChanged(access, conn.access)) {
      const denied = refusalFrom(
        new PermissionDenied("Page access changed during connection", "native_access_changed"),
      );
      conn.transport.close(denied.close.code, denied.close.reason);
      return false;
    }
    /** @type {number | null} */
    let nextDeadline;
    try {
      nextDeadline = this.policy.leaseExpiresAt(nextIdentity);
    } catch {
      const denied = refusalFrom(
        new PermissionDenied("Page access changed during connection", "native_access_changed"),
      );
      conn.transport.close(denied.close.code, denied.close.reason);
      return false;
    }
    if (typeof nextDeadline !== "number" || nextDeadline <= now) {
      const denied = refusalFrom(leaseExpiryError(nextIdentity, nextDeadline ?? 0));
      conn.transport.close(denied.close.code, denied.close.reason);
      return false;
    }
    conn.identity = nextIdentity;
    conn.expiresAt = nextDeadline;
    return true;
  }

  /** Close every browser connection. Host handles keep running.
   * @param {number} [code]
   * @param {string} [reason]
   */
  disconnectAll(code = 1000, reason = "Disconnected") {
    for (const conn of this.host.connections())
      if (!conn.trusted) conn.transport.close(code, reason);
  }

  async close() {
    this.disconnectAll();
    await this.repo?.shutdown();
  }

  /**
   * @param {PlainConnection} conn
   * @param {number} now
   */
  #denied(conn, now) {
    if (conn.trusted) return null;
    if (typeof conn.expiresAt === "number" && conn.expiresAt <= now)
      return refusalFrom(leaseExpiryError(conn.identity ?? {}, conn.expiresAt));
    // Any change to what this connection may do (losing
    // access, trash, a role or generation change, recovery) ends it with
    // access_changed, and the browser's rediscovery reports the new state.
    /** @type {ConnectionAccessShape | null} */
    let access;
    try {
      access = accessShape(this.policy.account(conn.identity));
    } catch {
      access = null;
    }
    if (!access || !conn.access || accessChanged(access, conn.access))
      return refusalFrom(
        new PermissionDenied("Page access changed during connection", "native_access_changed"),
      );
    return null;
  }

  /** The type module of a served document, or undefined for a kind no
   * module claims.
   * @param {HostDocument} doc
   */
  #moduleOf(doc) {
    return this.modules.get(doc.kind);
  }

  /** Whether a browser connection reads `doc`: it declared the document's
   * type at the format this build writes, or declared no formats. A
   * document with no module is readable.
   * @param {PlainConnection} conn
   * @param {HostDocument} doc
   */
  #canRead(conn, doc) {
    const module = this.#moduleOf(doc);
    if (!module || !Array.isArray(conn.formats)) return true;
    const format = WRITTEN_FORMATS[module.type];
    return conn.formats.some(
      (pair) =>
        Boolean(pair && typeof pair === "object") &&
        /** @type {{ type?: unknown; format?: unknown }} */ (pair).type === module.type &&
        /** @type {{ type?: unknown; format?: unknown }} */ (pair).format === format,
    );
  }

  /** The role gate. A write whose author lacks the access the document's
   * module says a write needs is stripped, unless the module refuses such
   * writes (`deniedWrites: "refuse"`): then it passes, and admission refuses
   * it by name. A document with no module passes too, so admission refuses
   * the write by name instead of stripping it.
   * @param {PlainConnection} conn
   * @param {HostDocument} doc
   */
  #canWrite(conn, doc) {
    const module = this.#moduleOf(doc);
    if (!module || module.deniedWrites === "refuse") return true;
    return this.#mayWrite(conn, module);
  }

  /** Whether `conn`'s author holds the access `module` says a browser write
   * needs. No browser holds it for a module whose writeAccess is null.
   * @param {PlainConnection} conn
   * @param {Readonly<DocumentModule>} module
   */
  #mayWrite(conn, module) {
    if (module.writeAccess === null) return false;
    try {
      this.policy.account(conn.identity, module.writeAccess);
      return true;
    } catch {
      return false;
    }
  }

  /** Schema gate and history capacity, before the module's admission: the
   * Page's stamp and the document's own stamps, from its module.
   * @param {{ features?: readonly string[] }} conn
   * @param {Readonly<DocumentModule>} module
   * @param {HostDocument} doc
   * @param {HostAutomergeDoc} live
   * @param {readonly Uint8Array[]} fresh
   */
  #gate(conn, module, doc, live, fresh) {
    const stamps = [this.pageFeatures(), ...(module.featureStamps?.(live) ?? [])];
    for (const stamp of stamps) {
      const missing = missingFeatures(stamp, conn.features ?? []);
      if (missing.length) throw refusalFrom(schemaUnsupported(missing));
    }
    const manifest = this.host.store.manifest(doc.id);
    const stored =
      (manifest?.snapshot?.bytes ?? 0) + (manifest?.chunks ?? []).reduce((n, c) => n + c.bytes, 0);
    const added = fresh.reduce((n, c) => n + c.byteLength, 0);
    if (stored + added > BACKEND_LIMITS.maxSnapshotBytes)
      throw new Refusal("history_capacity", "This prototype limits document history to 16 MiB");
  }

  /** Send a host message to readers synchronously, ahead of queued sync frames.
   * @param {HostDocument} doc
   * @param {unknown} message
   */
  publish(doc, message) {
    this.host.broadcast(doc.id, {
      messageId: crypto.randomUUID(),
      origin: { kind: "repo", id: HOST_SENDER_ID },
      payload: new Uint8Array(cbor.encode(message)),
    });
  }

  /**
   * @param {AdmissionActor} conn
   * @param {HostDocument} doc
   * @param {readonly Uint8Array[]} fresh
   * @param {Map<string, ActorClaim>} claims
   */
  #admitted(conn, doc, fresh, claims) {
    if (conn.trusted) return;
    try {
      if (fresh.length) this.onWrite(conn, doc);
    } catch {
      // Usage reporting must not interrupt attestation or publication.
    }
    /** @type {Record<string, string>} */
    const attested = {};
    for (const bytes of fresh) {
      const { hash, actor } = A.decodeChange(bytes);
      this.recent.delete(hash);
      this.recent.set(hash, actor);
      attested[hash] = actor;
    }
    while (this.recent.size > 256) {
      const oldest = this.recent.keys().next().value;
      if (oldest === undefined) break;
      this.recent.delete(oldest);
    }
    // Every actor these changes carry, not only new claims: a browser that
    // joined after an actor's claim has no profile for it yet.
    /** @type {Record<string, { principal: string; displayName?: string; driver?: string }>} */
    const actorProfiles = {};
    for (const actor of new Set(Object.values(attested))) {
      const claim = claims.get(actor) ?? this.host.actor(actor);
      if (typeof claim?.principal === "string")
        actorProfiles[actor] = {
          principal: claim.principal,
          displayName: claim.displayName,
          driver: claim.driver,
        };
    }
    // Readers of a document that carries host messages hear who wrote its
    // changes before they receive them; other documents' authors aren't
    // named to their readers.
    if (this.#moduleOf(doc)?.hostMessages)
      this.publish(doc, {
        kind: "actor-profiles",
        actorProfiles,
        attestedChanges: attested,
      });
    this.onActors({ actorProfiles, attestedChanges: attested });
  }

  /** Block a principal's comment writes on this Page, durably. Idempotent.
   * @param {string} principal
   * @param {string} code
   */
  #block(principal, code) {
    if (this.blocked.has(principal)) return;
    this.blocked.add(principal);
    void this.storage.put(BLOCKED + principal, { code, at: this.now() }).catch(() => {});
  }

  /**
   * @param {PlainConnection} conn
   * @param {HostDocument} doc
   * @param {Refusal} refusal
   * @param {DocumentModuleHost} family
   */
  #refused(conn, doc, refusal, family) {
    this.#moduleOf(doc)?.refused?.(conn, doc, refusal, family);
    // A client that retries a refused frame refuses again; log the first,
    // count the rest until the closed connection is released.
    const refusals = !conn.trusted && !conn.released ? conn.refusals : undefined;
    const seen = refusals?.get(refusal.code);
    if (seen) {
      seen.count++;
      return;
    }
    if (refusals) refusals.set(refusal.code, { count: 1, refusal, doc });
    this.onRefused(conn, refusal, { doc, repeats: 0 });
  }
}
