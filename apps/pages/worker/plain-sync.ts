import * as A from "@automerge/automerge";
import { cbor } from "../shared/cbor.ts";
import { WRITTEN_FORMATS } from "../model/document-types.ts";
import { BACKEND_LIMITS, assertStoredSize } from "../model/limits.ts";
import { BUILD_FEATURES, missingFeatures, schemaUnsupported } from "../model/schema-features.ts";
import { HostRepo, hostTreeOf } from "../sync/host-handle.ts";
import { Refusal, SyncHost } from "../sync/host.ts";
import { socketTransport } from "../sync/wire.ts";
import {
  admissionCloseCode,
  admissionCloseReason,
  admissionCode,
  logAdmissionDenied,
  withAdmissionReason,
} from "./admission-reasons.ts";
import { PAGE_FAMILY_MODULES, modulesByKind } from "./document-modules.ts";
import { ROUNDS_EMPTY, roundsStep } from "./plain-sync-log.ts";
import { PermissionDenied, leaseExpiryError } from "./policy.ts";
import { RENDER_CREDENTIAL } from "./render-links.ts";

export type PagesDurableObjectStorage = import("../types/pages.d.ts").PagesDurableObjectStorage;
export type PagesCompactIdentity = import("../types/pages.d.ts").PagesCompactIdentity;
export type HostAutomergeDoc = import("../sync/host.ts").HostAutomergeDoc;
export type HostConnection = import("../sync/host.ts").HostConnection;
export type HostDocument = import("../sync/host.ts").HostDocument;
export type AdmissionActor = import("../sync/host.ts").AdmissionActor;
export type ActorClaim = import("../sync/host.ts").ActorClaim;
export type SyncRoundMetrics = import("../sync/host.ts").SyncRoundMetrics;
export type WireSocket = import("../sync/wire.ts").WireSocket;
export type WireTransport = import("../sync/wire.ts").WireTransport;
export type PageAccessProjection = import("./access.ts").PageAccessProjection;
export type DocumentModule = import("./document-modules.ts").DocumentModule;
export type DocumentModuleHost = import("./document-modules.ts").DocumentModuleHost;
export type DocumentPolicy = import("./policy.ts").DocumentPolicy;
export type RoundsState = import("./plain-sync-log.ts").RoundsState;
export type RoundsEvent = import("./plain-sync-log.ts").RoundsEvent;
export type ConnectionAccessShape = {
  generation: number | string;
  role: string;
  canWrite: boolean;
  canComment: boolean;
  trashed: boolean;
};
export type RefusalMap = Map<string, { count: number; refusal: Refusal; doc: HostDocument }>;
export type PlainConnection = HostConnection & {
  identity?: Partial<PagesCompactIdentity>;
  /**
   * When set, the only document kinds this connection reads. A served
   * document of any other kind is never sent to it, whatever formats it
   * declared and whatever id it asks for. Unset, `formats` alone decide.
   */
  readableKinds?: ReadonlySet<string>;
  /**
   * `true`: every change this connection sends is stripped before
   * admission, for every document, whatever its access says. It is never
   * refused by name and reaches no other peer.
   */
  readOnly?: true;
  access?: Pick<ConnectionAccessShape, "role"> & Partial<ConnectionAccessShape>;
  rounds?: RoundsState;
  refusals?: RefusalMap;
  released?: boolean;
};

// The Page host's sync: plain Automerge sync, `recordStorage: "automerge"`.
// Browsers connect to a SyncHost (sync/host.ts). The
// HostRepo facade gives worker code handles over that same live document.
// Trusted edits and durability barriers use SyncHost's admission queue.
// History and actor claims live in the Page's own storage under `plain/`.
//
// Access comes from DocumentPolicy.account(identity): the ACL, trash,
// recovery and credential rules, checked on every frame and every delivery.
//
// A document is served under a kind, and every type-specific answer comes
// from that kind's module (document-modules.ts): the write access a browser
// needs and whether a write without it is stripped or refused, the feature
// stamps that gate a write, admission of its changes, what a refusal leaves
// behind, and whether it carries the Page's host messages. A document whose
// kind has no module is served for reading and refuses every write.
//
// A browser connection reads a document only when it declared the
// document's type at the format this build writes. The Page's host refuses
// a socket that lacks a member type (index.ts requireReadableDocuments), so
// this decides only for a type a Page may hold, such as `pages.sources`: a
// client that doesn't read it still syncs the Page and its comments.

const PREFIX = "plain/";
const BLOCKED = "host/comments-blocked/";
export const HOST_SENDER_ID = "pages-host";
const PUT_KEYS = 128;

/** SyncHost byte store over Durable Object storage, under `plain/`. */
export class PlainByteStore {
  declare storage;

  constructor(storage: PagesDurableObjectStorage) {
    this.storage = storage;
  }

  async load(key: string): Promise<Uint8Array<ArrayBuffer> | undefined> {
    const value = await this.storage.get(PREFIX + key);
    return value === undefined ? undefined : new Uint8Array(value as Uint8Array | ArrayBuffer);
  }
  /**
   * One put per 128 keys, in order. DocStore puts its manifest last, so a
   *  split write never commits a manifest before the objects it names.
   */
  async saveMany(entries: Array<readonly [string, Uint8Array]>) {
    for (const [key, value] of entries) assertStoredSize(PREFIX + key, value.byteLength);
    for (let i = 0; i < entries.length; i += PUT_KEYS)
      await this.storage.put(
        Object.fromEntries(
          entries.slice(i, i + PUT_KEYS).map(([k, v]) => [PREFIX + k, new Uint8Array(v)]),
        ),
      );
  }

  async remove(key: string) {
    await this.storage.delete(PREFIX + key);
  }

  async list(prefix: string): Promise<string[]> {
    const result: string[] = [];

    let startAfter: string | undefined;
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

export const transportReason = (reason: string) =>
  reason === "frame_too_large" ? "native_frame_too_large" : "native_frame_unsupported";

/**
 * The parts of pageAccess a live connection depends on.
 */
const accessShape = (access: PageAccessProjection): ConnectionAccessShape => ({
  generation: access.generation,
  role: access.role,
  canWrite: access.canWrite,
  canComment: access.canComment,
  trashed: !!access.trashed,
});

const accessChanged = (
  next: ConnectionAccessShape,
  current: Pick<ConnectionAccessShape, "role"> & Partial<ConnectionAccessShape>,
): boolean =>
  next.generation !== current.generation ||
  next.role !== current.role ||
  next.canWrite !== current.canWrite ||
  next.canComment !== current.canComment ||
  next.trashed !== current.trashed;

/**
 * Delete every key plain sync stores for a Page: history, orphaned parts,
 * actor claims and comment blocks. Idempotent.
 */
async function clearPlainStorage(storage: PagesDurableObjectStorage) {
  await clearPrefixes(storage, [PREFIX, BLOCKED]);
}

/**
 * Delete every key under each prefix, 128 at a time. Idempotent.
 */
export async function clearPrefixes(
  storage: PagesDurableObjectStorage,
  prefixes: readonly string[],
) {
  for (const prefix of prefixes) {
    let keys: string[];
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
 * holder's own principal and driver can claim one. A connection outside
 * presence (`ephemeral: false`) is never replaced: a socket asking for its id
 * gets a fresh one, so ids stay unique among open connections.
 */
export function plainSender<
  TConn extends {
    trusted?: boolean;
    closed?: boolean;
    senderId?: string;
    principal?: string;
    driver?: string;
    ephemeral?: boolean;
  },
>(
  connections: readonly TConn[],
  identity: Partial<PagesCompactIdentity>,
  requested: unknown,
  mint: () => string,
): { senderId: string; replaces: TConn | null } {
  if (typeof requested !== "string" || !SENDER_ID.test(requested))
    return { senderId: mint(), replaces: null };
  const holder = connections.find(
    (conn) => !conn.trusted && !conn.closed && conn.senderId === requested,
  );
  if (!holder) return { senderId: requested, replaces: null };
  if (
    holder.ephemeral !== false &&
    holder.principal === identity.principal &&
    holder.driver === identity.driver
  )
    return { senderId: requested, replaces: holder };
  return { senderId: mint(), replaces: null };
}

/** Per-sender sliding window for replacing an open plain-sync socket: allows
 * normal idle/restart reconnects while refusing a two-tab thrashing loop. */
export const REPLACEMENT_WINDOW_MS = 60_000;
export const MAX_REPLACEMENTS_PER_WINDOW = 6;
const MAX_TRACKED_REPLACEMENT_SENDERS = 128;
/** Loose changes above this share of a history limit are worth folding. */
const FOLD_SHARE = 0.05;

/**
 * Whether a document's history leaves no room for a browser's write.
 *
 * What counts is the folded size, within FOLD_SHARE. Loose changes past the
 * limit are about to be folded (`#admitted`), so a paste sent as several
 * changes isn't cut off by a fold still running. Twice the limit is full
 * however it is stored.
 */
export const historyFull = (
  { total, snapshot }: { total: number; snapshot: number },
  limit: number,
): boolean => total >= 2 * limit || (total >= limit && snapshot >= (1 - FOLD_SHARE) * limit);

export class ReplacementBudget {
  readonly #windowMs: number;
  readonly #max: number;
  readonly #events: Map<string, number[]> = new Map();

  constructor({
    windowMs = REPLACEMENT_WINDOW_MS,
    max = MAX_REPLACEMENTS_PER_WINDOW,
  }: { windowMs?: number; max?: number } = {}) {
    this.#windowMs = windowMs;
    this.#max = max;
  }

  #prune(key: string, now: number): number[] {
    const cutoff = now - this.#windowMs;
    const list = this.#events.get(key);
    if (!list) return [];
    const kept = list.filter((ts) => ts > cutoff);
    if (kept.length === 0) this.#events.delete(key);
    else if (kept.length !== list.length) this.#events.set(key, kept);
    return kept;
  }

  canReplace(key: string, now: number = Date.now()): boolean {
    return this.#prune(key, now).length < this.#max;
  }

  record(key: string, now: number = Date.now()): boolean {
    const kept = this.#prune(key, now);
    if (kept.length >= this.#max) return false;
    kept.push(now);
    this.#events.delete(key);
    this.#events.set(key, kept);
    while (this.#events.size > MAX_TRACKED_REPLACEMENT_SENDERS) {
      const oldest = this.#events.keys().next().value;
      if (oldest === undefined) break;
      this.#events.delete(oldest);
    }
    return true;
  }
}

export const replacementKey = (identity: Partial<PagesCompactIdentity>, senderId: string) =>
  `${identity.principal ?? ""}\0${identity.driver ?? ""}\0${senderId}`;

/** The close for a connection a newer socket from the same tab replaced. */
export function plainSessionReplaced() {
  return withAdmissionReason(
    new PermissionDenied("This tab connected again on another socket", "plain_session_replaced"),
    "plain_session_replaced",
  );
}

/**
 * The close a refused connection gets, from an admission error.
 */
function refusalFrom(
  error: Error & { status?: number; code?: string },
  code: string = admissionCode(error),
): Refusal & { close: { code: number; reason: string } } {
  return new Refusal(code, error.message, {
    fatal: true,
    close: { code: admissionCloseCode(error), reason: admissionCloseReason(error) },
  }) as Refusal & { close: { code: number; reason: string } };
}

/**
 * The refusal for a write to a document whose kind has no module. Not
 * fatal: the connection's other documents keep syncing.
 */
const noModule = (doc: HostDocument) =>
  new Refusal("request_rejected", `This host has no type module for ${doc.kind} documents`);

/**
 * The refusal for a browser write a module refuses rather than strips
 * (`deniedWrites: "refuse"`). Not fatal, and it blocks no one.
 */
const hostOnly = (doc: HostDocument) =>
  new Refusal("request_rejected", `Only the Page's host writes its ${doc.kind} document`);

export class PlainSync {
  declare storage;
  declare modules;
  declare pageFeatures;
  declare policy;
  declare now;
  declare onRefused;
  declare onRounds;
  declare onActors;
  declare onWrite;

  declare onCompactionFailed: (
    doc: HostDocument,
    error: unknown,
    attempt: { failures: number },
  ) => void;
  declare blocked: Set<string>;
  declare recent: Map<string, string>;
  declare hostActorPrefix: string | undefined;
  declare repo: HostRepo | undefined;
  declare host;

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
   * connection's sync-round latency (plain-sync-log.ts roundsStep).
   * `onCompactionFailed(doc, error)` reports a compaction that failed after
   * its frame was stored and acked.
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
  }: {
    storage: PagesDurableObjectStorage;
    policy: DocumentPolicy;
    modules?: readonly Readonly<DocumentModule>[];
    now?: () => number;
    pageFeatures?: () => string[];
    onRefused?: (
      conn: PlainConnection,
      refusal: Refusal,
      info: { doc: HostDocument; repeats: number },
    ) => void;
    onRounds?: (
      conn: PlainConnection,
      summary: import("./plain-sync-log.ts").RoundsSummary,
    ) => void;
    onCompactionFailed?: (doc: HostDocument, error: unknown, attempt: { failures: number }) => void;
    onActors?: (delta: {
      actorProfiles: Record<string, { principal: string; displayName?: string; driver?: string }>;
      attestedChanges: Record<string, string>;
    }) => void;
    onJoined?: (
      conn: PlainConnection,
      doc: Pick<HostDocument, "id">,
      hostMessages: boolean,
    ) => void;
    onWrite?: (conn: PlainConnection, doc: HostDocument) => void;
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
    this.onCompactionFailed = onCompactionFailed;

    this.blocked = new Set();

    this.recent = new Map();

    this.hostActorPrefix = undefined;

    this.repo = undefined;
    // What a module's hooks may act on.

    const family: DocumentModuleHost = {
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
        // A connection outside presence sends none: its frames are dropped.
        // Comment typing frames also require comment permission so a viewer
        // cannot spoof "typing…" in a thread.
        ephemeral: (conn, _doc, envelope) => {
          if (conn.ephemeral === false) return false;
          if (!(conn.access as ConnectionAccessShape | undefined)?.canComment) {
            try {
              const decoded = cbor.decode(envelope.payload) as { kind?: unknown } | null;
              if (decoded && typeof decoded === "object" && decoded.kind === "comment-typing")
                return false;
            } catch {
              return false;
            }
          }
          return true;
        },
        admit: async (conn, doc, live, fresh, preview, actorPrincipal) => {
          const module = this.#moduleOf(doc);
          if (!module) throw noModule(doc);
          // The role gate passed a write this module refuses instead of
          // stripping (#canWrite).
          if (module.deniedWrites === "refuse" && !this.#mayWrite(conn, module))
            throw hostOnly(doc);
          this.#gate(conn, module, doc, live, fresh);
          this.#requireRoom(module, doc);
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
        // Kept with the joined documents, so the wait outlasts hibernation.
        awaited: (conn, id) => {
          if (!conn.trusted) onJoined(conn, { id }, false);
        },
        refused: (conn, doc, refusal) => this.#refused(conn, doc, refusal, family),
        synced: (conn, _doc, round) => {
          if (!conn.trusted) this.#rounds(conn, { type: "round", ...round });
        },
        compactionFailed: (doc, error, attempt) => onCompactionFailed(doc, error, attempt),
        released: (conn) => this.#released(conn),
        readyForChanges: (doc) => this.#moduleOf(doc)?.readyForChanges,
      },
    });
  }

  /**
   * Load claims and blocks, serve `documentIds`, and expose the host handles.
   */
  async load(
    documentIds: Array<readonly [string, string]>,
    { deleted = false }: { deleted?: boolean } = {},
  ) {
    const bytes = new PlainByteStore(this.storage);
    const savedPrefix = await bytes.load("host-actor-prefix");
    this.hostActorPrefix = savedPrefix
      ? (cbor.decode(savedPrefix) as string)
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

  serve(documentId: string, kind: string) {
    this.host.register(treeOf(documentId), kind);
  }

  /**
   * Every admitted host edit to `documentIds` is stored.
   */
  async flush(documentIds: string[]) {
    await this.repo?.flush(documentIds);
  }

  /**
   * Whether this host's storage holds history for `documentId`, whether or
   *  not it serves it.
   */
  async stored(documentId: string) {
    return !!(await this.host.store.open(treeOf(documentId)));
  }

  /**
   * SyncHost.settled for `documentId`: the frames handed over so far are
   *  applied or refused.
   */
  settled(documentId: string) {
    return this.host.settled(treeOf(documentId));
  }

  /**
   * Durable heads of a document, from its stored manifest.
   */
  durableHeads(documentId: string) {
    return this.host.durableHeads(treeOf(documentId));
  }

  readonly #replacements = new ReplacementBudget();

  /**
   * plainSender over this host's connections.
   */
  sender(
    identity: Partial<PagesCompactIdentity>,
    requested: unknown,
    mint: () => string = () => `b-${crypto.randomUUID()}`,
  ) {
    return plainSender(this.host.connections(), identity, requested, mint);
  }

  canReplace(identity: Partial<PagesCompactIdentity>, senderId: string, now = Date.now()): boolean {
    return this.#replacements.canReplace(replacementKey(identity, senderId), now);
  }

  recordReplacement(
    identity: Partial<PagesCompactIdentity>,
    senderId: string,
    now = Date.now(),
  ): boolean {
    return this.#replacements.record(replacementKey(identity, senderId), now);
  }

  /**
   * Accept an authenticated browser socket. Returns the connection.
   *  `formats` are the `{ type, format }` pairs the client reads; a
   *  connection without them reads every served document. `readableKinds`
   *  narrows that to the kinds listed, and `readOnly` strips every change
   *  it sends (PlainConnection). `ephemeral: false`
   *  keeps the connection out of presence: it is not in `profiles()`, and it
   *  neither sends nor receives an ephemeral frame (HostConnection). When
   *  `transport` is provided (hibernatable WebSocket), it is used directly
   *  instead of wrapping `socket` with event listeners.
   */
  accept(
    socket: WireSocket,
    identity: Partial<PagesCompactIdentity>,
    {
      features = [],
      formats,
      senderId,
      transport,
      readableKinds,
      readOnly,
      ephemeral,
    }: {
      features?: string[];
      formats?: readonly unknown[];
      senderId?: string;
      transport?: WireTransport;
      readableKinds?: ReadonlySet<string>;
      readOnly?: boolean;
      ephemeral?: boolean;
    } = {},
  ): PlainConnection {
    const wireTransport =
      transport ??
      socketTransport(socket, {
        onRejected: (reason: string) =>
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
      ...(readableKinds && { readableKinds }),
      ...(readOnly === true && { readOnly }),
      ...(ephemeral === false && { ephemeral }),
    });
    return conn;
  }

  /**
   * Restore a hibernated socket after Durable Object wake. Keeps the
   *  admission-time `access` and `expiresAt` until `extendLeases()` or an
   *  alarm check updates or closes it, and rejoins previously synced docs.
   */
  rehydrate(
    transport: WireTransport,
    {
      identity,
      senderId,
      features = [],
      formats,
      access,
      expiresAt,
      joined = [],
    }: {
      identity: Partial<PagesCompactIdentity>;
      senderId: string;
      features?: string[];
      formats?: readonly unknown[];
      access: Pick<ConnectionAccessShape, "role"> & Partial<ConnectionAccessShape>;
      expiresAt?: number;
      joined?: string[];
    },
  ): PlainConnection {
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

  #rounds(conn: PlainConnection, event: RoundsEvent) {
    const { state, emit } = roundsStep(conn.rounds ?? ROUNDS_EMPTY, event);
    conn.rounds = state;
    if (emit) this.onRounds(conn, emit);
  }

  /**
   * A closed browser connection with nothing left running: its last rounds
   *  and repeated refusals.
   */
  #released(conn: PlainConnection) {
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
   * lease moves to the renewed credential's deadline, and so does a render
   * capability's: its leases are derived again, and its own `expiresAt`
   * still bounds them. OIDC keeps its original absolute deadline.
   */
  renew(conn: PlainConnection, renewed: Partial<PagesCompactIdentity>) {
    const access = accessShape(this.policy.account(renewed));
    if (!conn.access || accessChanged(access, conn.access))
      throw new PermissionDenied("Page access changed during renewal", "native_access_changed");
    const kind = conn.identity?.credentialKind;
    if (kind === "api-key" || kind === RENDER_CREDENTIAL) {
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
      const conn: PlainConnection = rawConn;
      if (conn.trusted || conn.closed) continue;
      if (typeof conn.expiresAt === "number" && conn.expiresAt <= now) {
        const denied = refusalFrom(leaseExpiryError(conn.identity ?? {}, conn.expiresAt));
        conn.transport.close(denied.close.code, denied.close.reason);
        closed++;
        continue;
      }

      let access: ConnectionAccessShape | null;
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

      let nextDeadline: number | null;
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

  /** `senderId → profile` for connected browsers, for presence labels. A
   * connection outside presence (`ephemeral: false`) is not listed. */
  profiles() {
    const now = this.now();

    const result: Record<string, { principal?: string; displayName?: string; driver?: string }> =
      {};
    for (const conn of this.host.connections())
      if (
        !conn.trusted &&
        !conn.closed &&
        conn.ephemeral !== false &&
        !this.#denied(conn, now) &&
        conn.senderId
      )
        result[conn.senderId] = {
          principal: conn.principal,
          displayName: conn.displayName,
          driver: conn.driver,
        };
    return result;
  }

  /**
   * The stored claim on `actor`, or undefined.
   */
  claim(actor: string) {
    return this.host.actor(actor);
  }

  /** Claimed actors and recently attested change hashes. */
  actorSnapshot() {
    const actorProfiles: Record<
      string,
      { principal: string; displayName?: string; driver?: string }
    > = {};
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
   */
  async forget(documentIds: readonly string[]) {
    for (const documentId of documentIds) await this.host.durableHeads(treeOf(documentId));
    await clearPlainStorage(this.storage);
    this.blocked.clear();
  }

  /**
   * Re-evaluate a hibernated connection against refreshed identity leases
   *  (e.g. updated organization memberships on alarm). Closes with
   *  `access_changed` if the effective role/grant changed; otherwise updates
   *  `conn.identity` and `conn.expiresAt`.
   */
  refreshIdentity(conn: PlainConnection, nextIdentity: Partial<PagesCompactIdentity>) {
    if (conn.trusted || conn.closed) return false;
    const now = this.now();

    let access: ConnectionAccessShape | null;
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

    let nextDeadline: number | null;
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

  /**
   * Close every browser connection. Host handles keep running.
   */
  disconnectAll(code: number = 1000, reason: string = "Disconnected") {
    for (const conn of this.host.connections())
      if (!conn.trusted) conn.transport.close(code, reason);
  }

  async close() {
    this.disconnectAll();
    await this.repo?.shutdown();
  }

  #denied(conn: PlainConnection, now: number) {
    if (conn.trusted) return null;
    if (typeof conn.expiresAt === "number" && conn.expiresAt <= now)
      return refusalFrom(leaseExpiryError(conn.identity ?? {}, conn.expiresAt));
    // Any change to what this connection may do (losing
    // access, trash, a role or generation change, recovery) ends it with
    // access_changed, and the browser's rediscovery reports the new state.

    let access: ConnectionAccessShape | null;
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

  /**
   * The type module of a served document, or undefined for a kind no
   *  module claims.
   */
  #moduleOf(doc: HostDocument) {
    return this.modules.get(doc.kind);
  }

  /**
   * Whether a browser connection reads `doc`: its `readableKinds`, when set,
   *  list the document's kind, and it declared the document's type at the
   *  format this build writes, or declared no formats. A document with no
   *  module is readable unless `readableKinds` leave it out.
   */
  #canRead(conn: PlainConnection, doc: HostDocument) {
    if (conn.readableKinds && !conn.readableKinds.has(doc.kind)) return false;
    const module = this.#moduleOf(doc);
    if (!module || !Array.isArray(conn.formats)) return true;
    const format = WRITTEN_FORMATS[module.type];
    return conn.formats.some(
      (pair) =>
        Boolean(pair && typeof pair === "object") &&
        (pair as { type?: unknown; format?: unknown }).type === module.type &&
        (pair as { type?: unknown; format?: unknown }).format === format,
    );
  }

  /**
   * The role gate. A read-only connection's write is stripped. A write whose
   *  author lacks the access the document's module says a write needs is
   *  stripped, unless the module refuses such writes (`deniedWrites:
   *  "refuse"`): then it passes, and admission refuses it by name. A document
   *  with no module passes too, so admission refuses the write by name
   *  instead of stripping it.
   */
  #canWrite(conn: PlainConnection, doc: HostDocument) {
    if (conn.readOnly) return false;
    const module = this.#moduleOf(doc);
    if (!module || module.deniedWrites === "refuse") return true;
    return this.#mayWrite(conn, module);
  }

  /**
   * Whether `conn`'s author holds the access `module` says a browser write
   *  needs. No browser holds it for a module whose writeAccess is null.
   */
  #mayWrite(conn: PlainConnection, module: Readonly<DocumentModule>) {
    if (module.writeAccess === null) return false;
    try {
      this.policy.account(conn.identity, module.writeAccess);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Schema gate and history capacity, before the module's admission: the
   *  Page's stamp and the document's own stamps, from its module.
   */
  #gate(
    conn: { features?: readonly string[] },
    module: Readonly<DocumentModule>,
    doc: HostDocument,
    live: HostAutomergeDoc,
    fresh: readonly Uint8Array[],
  ) {
    const stamps = [this.pageFeatures(), ...(module.featureStamps?.(live) ?? [])];
    for (const stamp of stamps) {
      const missing = missingFeatures(stamp, conn.features ?? []);
      if (missing.length) throw refusalFrom(schemaUnsupported(missing));
    }
    const stored = this.#historyBytes(doc.id).total;
    const added = fresh.reduce((n, c) => n + c.byteLength, 0);
    if (stored + added > BACKEND_LIMITS.maxSnapshotBytes)
      throw new Refusal("history_capacity", "This prototype limits document history to 16 MiB");
  }

  /** Bytes stored for a document: `snapshot` folded, `chunks` written since. */
  #historyBytes(tree: string): { total: number; snapshot: number; chunks: number } {
    const manifest = this.host.store.manifest(tree);
    const chunks = (manifest?.chunks ?? []).reduce((n, c) => n + c.bytes, 0);
    const snapshot = manifest?.snapshot?.bytes ?? 0;
    return { total: snapshot + chunks, snapshot, chunks };
  }

  /** Refuse a browser's write to a document at its module's own limit. */
  #requireRoom(module: Readonly<DocumentModule>, doc: HostDocument) {
    const limit = module.maxHistoryBytes;
    if (limit === undefined) return;
    if (historyFull(this.#historyBytes(doc.id), limit))
      throw new Refusal(
        "history_capacity",
        `This ${module.revisionNoun} has no room for more edits`,
      );
  }

  /** Bytes of history stored for `documentId`. */
  historyBytes(documentId: string): number {
    return this.#historyBytes(treeOf(documentId)).total;
  }

  /** Store `documentId`'s history as one snapshot, its smallest form. */
  compact(documentId: string): Promise<void> {
    return this.host.compact(treeOf(documentId));
  }

  /**
   * Send a host message to readers synchronously, ahead of queued sync frames.
   */
  publish(doc: HostDocument, message: unknown) {
    this.host.broadcast(doc.id, {
      messageId: crypto.randomUUID(),
      origin: { kind: "repo", id: HOST_SENDER_ID },
      payload: cbor.encode(message),
    });
  }

  #admitted(
    conn: AdmissionActor,
    doc: HostDocument,
    fresh: readonly Uint8Array[],
    claims: Map<string, ActorClaim>,
  ) {
    if (conn.trusted) return;
    // Loose changes take many times the room they do in a snapshot, so near
    // the limit they are folded in before a write is refused for them.
    const limit = this.#moduleOf(doc)?.maxHistoryBytes;
    if (limit !== undefined) {
      const { total, chunks } = this.#historyBytes(doc.id);
      if (total > 0.75 * limit && chunks > FOLD_SHARE * limit)
        this.host
          .compact(doc.id)
          .catch((error: unknown) => this.onCompactionFailed(doc, error, { failures: 1 }));
    }
    try {
      if (fresh.length) this.onWrite(conn, doc);
    } catch {
      // Usage reporting must not interrupt attestation or publication.
    }

    const attested: Record<string, string> = {};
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

    const actorProfiles: Record<
      string,
      { principal: string; displayName?: string; driver?: string }
    > = {};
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

  /**
   * Block a principal's comment writes on this Page, durably. Idempotent.
   */
  #block(principal: string, code: string) {
    if (this.blocked.has(principal)) return;
    this.blocked.add(principal);
    void this.storage.put(BLOCKED + principal, { code, at: this.now() }).catch(() => {});
  }

  #refused(conn: PlainConnection, doc: HostDocument, refusal: Refusal, family: DocumentModuleHost) {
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
