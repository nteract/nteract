import type { DurableObjectState, WebSocket as WorkerSocket } from "@cloudflare/workers-types";
import * as A from "@automerge/automerge";
import type { HostEnv } from "./host-env.ts";
import { socketPair, socketUpgrade } from "./socket-upgrade.ts";
import {
  documentFeatures,
  missingFeatures,
  parseDeclaredFeatures,
  schemaUnsupported,
} from "../model/schema-features.ts";
import {
  type FormatPair,
  parseDeclaredFormats,
  recordDocumentFormats,
} from "../model/document-types.ts";
import { logUsage, requestClient } from "./usage.ts";
import { UsageSession } from "./usage-session.ts";
import { MISSING_EDITS_MESSAGE } from "../shared/receipts.ts";
import { authenticate, HttpError } from "./auth.ts";
import { OIDC_REAUTH_MS, encodeSocketAttachment, parseSocketAttachment } from "./hibernation.ts";
import { type PlainSync, plainSessionReplaced } from "./plain-sync.ts";
import { type DocumentPolicy, PermissionDenied, leaseExpiryError } from "./policy.ts";
import {
  admissionCloseCode,
  admissionCloseReason,
  admissionCode,
  admissionReason,
  logAdmissionDenied,
  withAdmissionReason,
} from "./admission-reasons.ts";
import type { ProjectLease } from "./project-lease.ts";
import type { ContentActivity } from "./content-activity.ts";
import type { CommentInboxWriter } from "./comment-inbox-writer.ts";
import type { ProjectAccessSnapshot } from "./project-access.ts";
import type { PageActivity } from "./page-activity.ts";
import {
  ACTIVITY_EPOCH_KEY,
  refuseSocket,
  requirePlainSyncClient,
  requireReadableDocuments,
  syncCloseReason,
} from "./host-support.ts";
import {
  type HibernatedAttach,
  type HibernatedEntry,
  type HostHandle,
  type PageHostRecord,
  type PageIdentity,
  type SocketTerms,
  type SocketWire,
  loadedPageValue,
} from "./page-host-types.ts";

type CompactIdentity = import("../types/pages.d.ts").PagesCompactIdentity;
type Attachment = import("../types/pages.d.ts").PagesSocketAttachment;

export interface PageSyncConnectHost {
  readonly ctx: DurableObjectState;
  readonly env: HostEnv;
  readonly handle?: HostHandle;
  readonly metadata: PageHostRecord | undefined;
  readonly plain?: PlainSync;
  readonly policy?: DocumentPolicy;
  readonly wires: Set<SocketWire>;
  readonly wirePrincipals: Map<SocketWire, string>;
  readonly hibernated: Map<WorkerSocket, HibernatedEntry>;
  readonly oidcSessionChecks: WeakMap<object, NonNullable<Attachment["sessionCheck"]>>;
  readonly projectAccess: ProjectAccessSnapshot | null;
  readonly extendingLeases: boolean | undefined;
  readonly projectLease?: ProjectLease;
  readonly activity?: PageActivity;
  readonly contentActivity?: ContentActivity;
  readonly commentInbox?: CommentInboxWriter | null;
  rehydrated: boolean;
  storedActivity: { epoch: string; revision: number } | null;
  isInheritedLeaseEnd(deadline: number): boolean;
  formatRefusal(): unknown;
  activityState(): PageActivity;
  supportsHibernation(): boolean;
  attachHibernatedSocket(attach: HibernatedAttach): HibernatedEntry;
  persistSocketAttachment(entry?: HibernatedEntry): void;
  nextProjectLeaseDeadline(): number | null;
  ensureProjectLease(): ProjectLease;
  storageRefusal(): unknown;
  broadcastProfiles(): void;
  broadcastActivity(): void;
  broadcastActorSnapshot(): void;
  scheduleNextAlarm(options?: { throwOnError?: boolean }): Promise<void>;
}

export async function waitForHeads(
  host: PageSyncConnectHost,
  heads: unknown,
  declared?: unknown,
  target = host.handle,
): Promise<void> {
  if (
    !Array.isArray(heads) ||
    heads.length < 1 ||
    heads.length > 128 ||
    heads.some((head) => typeof head !== "string" || !/^[0-9a-f]{64}$/.test(head))
  )
    throw new HttpError(400, "Invalid heads");
  const handle = loadedPageValue(target, "document handle");
  if (A.hasHeads(handle.doc(), heads)) return;
  const features =
    declared === undefined
      ? []
      : Array.isArray(declared) && declared.every((id) => typeof id === "string")
        ? parseDeclaredFeatures(declared.join(","))
        : null;
  if (!features) throw new HttpError(400, "Invalid schema_features");
  const refusal = () => {
    // The Page's stamp gates both documents; a derived target (e.g. comments)
    // gates writes with its own stamp too, scoped so the viewer keeps Page
    // editing open when only comments use an unsupported feature.
    const pageDoc = loadedPageValue(host.handle, "document handle").doc();
    const pageMissing = missingFeatures(documentFeatures(pageDoc), features);
    if (pageMissing.length)
      return withAdmissionReason(schemaUnsupported(pageMissing), "schema_unsupported");
    const targetDoc = handle.doc();
    if (targetDoc !== pageDoc) {
      const targetMissing = missingFeatures(documentFeatures(targetDoc), features);
      if (targetMissing.length) {
        const error = schemaUnsupported(targetMissing);
        (error.details as { features: readonly string[]; document?: string }).document = "comments";
        return withAdmissionReason(error, "schema_unsupported");
      }
    }
    return null;
  };
  const refused = refusal();
  if (refused) throw refused;
  await new Promise<void>((resolve, reject) => {
    const changed = () => {
      if (A.hasHeads(handle.doc(), heads)) {
        clearTimeout(timer);
        handle.off("heads-changed", changed);
        resolve();
      }
    };
    const timer = setTimeout(() => {
      handle.off("heads-changed", changed);
      reject(
        refusal() ??
          withAdmissionReason(new HttpError(409, MISSING_EDITS_MESSAGE), "receipt_heads_missing"),
      );
    }, 10_000);
    handle.on("heads-changed", changed);
    changed();
  });
}

/** The Page, account and member socket quotas. Returns the refusal for a
 * connection over one, or undefined. `replacing` is a wire the new
 * connection will close once admitted; it doesn't count. */
function connectionCapacity(
  host: PageSyncConnectHost,
  identity: Partial<CompactIdentity>,
  replacing?: unknown,
) {
  const full = (message: string) =>
    withAdmissionReason(new HttpError(429, message), "connection_capacity");
  const held =
    host.wires.size - (replacing && [...host.wires].some((wire) => wire === replacing) ? 1 : 0);
  if (held >= 24) return full("Too many connected peers");
  const principals = [...host.wirePrincipals]
    .filter(([wire]) => wire !== replacing)
    .map(([, principal]) => principal);
  if (principals.filter((principal) => principal === identity.principal).length >= 4)
    return full("Too many connections for this account");
  if (
    identity.principal !== loadedPageValue(host.metadata, "metadata").owner &&
    principals.filter((principal) => principal !== loadedPageValue(host.metadata, "metadata").owner)
      .length >= 20
  )
    return full("Member connection capacity reached");
  return undefined;
}

export function connect(
  host: PageSyncConnectHost,
  request: Request,
  identity: PageIdentity,
  terms: SocketTerms = {},
): Response {
  if (request.headers.get("upgrade")?.toLowerCase() !== "websocket")
    throw new HttpError(426, "WebSocket upgrade required");
  // A record in a format this build doesn't write serves no document.
  const unopened = host.formatRefusal();
  if (unopened) return refuseSocket(unopened, identity);
  const epochs = new URL(request.url).searchParams.getAll("activity_epoch");
  if (epochs.length) {
    if (
      epochs.length !== 1 ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(epochs[0])
    )
      throw new HttpError(400, "Invalid activity_epoch");
    // Discovery and the socket must refer to the same resident host.
    // Reject before allocating a socket so the browser rediscovers after a
    // restart instead of permanently rejecting the new host's snapshots.
    if (epochs[0] !== host.activityState().epoch)
      throw withAdmissionReason(
        new HttpError(409, "Page activity session changed; reconnect"),
        "activity_epoch_changed",
      );
  }
  // The build's schema features, for SyncHost's schema gate. A viewer from
  // before the stamp sends none: the baseline.
  const declared = new URL(request.url).searchParams.getAll("schema_features");
  const features = declared.length > 1 ? null : parseDeclaredFeatures(declared[0]);
  if (!features) throw new HttpError(400, "Invalid schema_features");
  // The document formats the client reads, for requireReadableDocuments.
  const formats = new URL(request.url).searchParams.getAll("formats");
  const readable = formats.length > 1 ? null : parseDeclaredFormats(formats[0]);
  if (!readable) throw new HttpError(400, "Invalid formats");
  // A plain socket from a tab that already holds one replaces it, so the
  // stale socket's slot is free for this one — up to the per-sender
  // replacement budget, so two processes sharing a sender ID can't thrash.
  const plainHost = loadedPageValue(host.plain, "sync host");
  // A socket outside presence never takes a requested id: it gets a fresh
  // one and replaces nothing, so it cannot displace a member's tab that
  // shares its principal and driver.
  const sender =
    terms.ephemeral === false
      ? plainHost.sender(identity, null)
      : plainHost.sender(identity, new URL(request.url).searchParams.get("sender"));
  if (sender.replaces && !plainHost.canReplace(identity, sender.senderId)) {
    return refuseSocket(
      withAdmissionReason(
        new HttpError(429, "Too many reconnections for this tab"),
        "connection_capacity",
      ),
      identity,
    );
  }
  const capacity = connectionCapacity(host, identity, sender.replaces?.wire);
  if (capacity) return refuseSocket(capacity, identity);
  try {
    requirePlainSyncClient(request);
    requireReadableDocuments(
      readable,
      loadedPageValue(
        recordDocumentFormats(loadedPageValue(host.metadata, "metadata")),
        "document format record",
      ),
      terms.requiredTypes,
    );
  } catch (error) {
    return refuseSocket(error, identity);
  }
  return connectPlain(host, request, identity, features, sender, readable, terms);
}

/** connect()'s socket. HTTP authentication already named the
 * principal; the socket speaks plain Automerge sync (sync/wire.ts), and
 * PlainSync checks access on every frame. No handshake, no signing key.
 * `sender` is PlainSync.sender's decision for this socket's presence id,
 * `formats` the document formats its client declared it reads, and
 * `terms` how it differs from a signed-in reader's socket. */
function connectPlain(
  host: PageSyncConnectHost,
  request: Request,
  identity: PageIdentity,
  features: string[],
  sender: ReturnType<PlainSync["sender"]>,
  formats: FormatPair[],
  terms: SocketTerms = {},
): Response {
  const presence = terms.ephemeral !== false;
  const pair = socketPair();
  const client = pair[0],
    socket = pair[1];
  const syncUsage = {
    surface: "browser-sync",
    identity,
    labels: requestClient(request),
    pageId: host.metadata?.pageId,
  };
  const started = Date.now();
  // Validate admission before calling `ctx.acceptWebSocket`, so a refused
  // connection never enters the runtime's hibernatable socket table.
  let admittedAccess;
  let admittedExpiresAt;
  try {
    admittedAccess = loadedPageValue(host.policy, "access policy").account(identity);
    admittedExpiresAt = loadedPageValue(host.policy, "access policy").leaseExpiresAt(identity);
  } catch (error) {
    socket.accept();
    logAdmissionDenied(error, { stage: "native", identity });
    logUsage(
      {
        action: "sync.open",
        ...syncUsage,
        admitted: false,
        outcome: admissionReason(error),
        latencyMs: 0,
      },
      host.env,
    );
    try {
      socket.close(admissionCloseCode(error), admissionCode(error));
    } catch {
      /* Already closed. */
    }
    return socketUpgrade(client);
  }
  // A socket that renews its own credential stays resident: the
  // hibernated path re-authenticates with an OIDC session check only. So
  // does a socket with any other term, which a hibernated socket's
  // attachment does not carry.
  const resident =
    terms.renew !== undefined ||
    terms.readOnly !== undefined ||
    terms.readableKinds !== undefined ||
    terms.ephemeral !== undefined ||
    terms.requiredTypes !== undefined;
  const sessionCheck = resident ? null : (host.oidcSessionChecks?.get(identity) ?? null);
  const reauthAt = started + OIDC_REAUTH_MS;
  const projectBound =
    admittedExpiresAt !== null &&
    Number.isFinite(admittedExpiresAt) &&
    host.isInheritedLeaseEnd(admittedExpiresAt) &&
    admissionReason(leaseExpiryError(identity, admittedExpiresAt)) === "project_lease_expired";
  const stateFrames = new URL(request.url).searchParams.get("view_state") === "1";
  const attachment =
    host.supportsHibernation() && sessionCheck
      ? encodeSocketAttachment({
          senderId: sender.senderId,
          started,
          expiresAt: admittedExpiresAt,
          reauthAt,
          projectBound,
          joined: [],
          features,
          formats,
          access: {
            generation: admittedAccess.generation,
            role: admittedAccess.role,
            canWrite: admittedAccess.canWrite,
            canComment: admittedAccess.canComment,
            trashed: admittedAccess.trashed,
          },
          identity,
          sessionCheck,
          usageState: { name: "open", nextAt: started + 30_000 },
          pageId: host.metadata?.pageId,
          stateFrames,
        })
      : null;
  // Verify the slimmed attachment identity still satisfies policy before
  // registering the socket with `ctx.acceptWebSocket`.
  let parsedAttachment = attachment ? parseSocketAttachment(attachment) : null;
  if (parsedAttachment) {
    try {
      loadedPageValue(host.policy, "access policy").account(parsedAttachment.identity);
    } catch {
      parsedAttachment = null;
    }
  }

  if (parsedAttachment) {
    host.ctx.acceptWebSocket(socket);
    socket.serializeAttachment(attachment);
    host.rehydrated = true;
    let entry;
    try {
      entry = host.attachHibernatedSocket({
        ws: socket,
        att: parsedAttachment,
        labels: syncUsage.labels,
        rehydrated: false,
      });
    } catch (error) {
      try {
        socket.close(admissionCloseCode(error), admissionCode(error));
      } catch {
        /* Already closed. */
      }
      throw error;
    }
    host.persistSocketAttachment(entry);
    if (sender.replaces && !sender.replaces.closed) {
      loadedPageValue(host.plain, "sync host").recordReplacement(identity, sender.senderId);
      const replaced = plainSessionReplaced();
      logAdmissionDenied(replaced, { stage: "native", identity });
      sender.replaces.transport.close(admissionCloseCode(replaced), admissionCode(replaced));
    }
    const projectDeadline = host.nextProjectLeaseDeadline();
    if (projectDeadline !== null) host.ensureProjectLease().leaseBound(projectDeadline);
    logUsage(
      {
        action: "sync.open",
        ...syncUsage,
        admitted: true,
        outcome: "ok",
        latencyMs: Date.now() - started,
      },
      host.env,
    );
    const activity = host.activityState();
    if (!host.storedActivity && !host.storageRefusal()) {
      host.storedActivity = { epoch: activity.epoch, revision: activity.revision };
      const saveEpoch = host.ctx.storage
        .put(ACTIVITY_EPOCH_KEY, host.storedActivity)
        .catch(() => {});
      if (typeof host.ctx.waitUntil === "function") host.ctx.waitUntil(saveEpoch);
      else void saveEpoch;
    }
    host.broadcastProfiles();
    host.broadcastActivity();
    host.broadcastActorSnapshot();
    const alarm = host.scheduleNextAlarm();
    if (typeof host.ctx.waitUntil === "function") host.ctx.waitUntil(alarm);
    else void alarm;
    return socketUpgrade(client);
  }

  // Resident fallback when the credential is not an OIDC session with a
  // derived lookup, the runtime lacks WebSocket hibernation, the serialized
  // attachment exceeds Cloudflare's 2 KiB cap, or the slimmed attachment
  // identity does not satisfy policy.
  socket.accept();
  const conn = loadedPageValue(host.plain, "sync host").accept(socket, identity, {
    features,
    formats,
    senderId: sender.senderId,
    readableKinds: terms.readableKinds,
    readOnly: terms.readOnly,
    ephemeral: terms.ephemeral,
    stateFrames,
  });
  const wire = {
    disconnect: async (code?: number, reason?: string) =>
      conn.transport.close(code ?? 1000, reason ?? "Disconnected"),
  };
  conn.wire = wire;
  // After the new socket is in: the replaced one's close releases its slot.
  if (sender.replaces && !sender.replaces.closed) {
    loadedPageValue(host.plain, "sync host").recordReplacement(identity, sender.senderId);
    const replaced = plainSessionReplaced();
    logAdmissionDenied(replaced, { stage: "native", identity });
    sender.replaces.transport.close(admissionCloseCode(replaced), admissionCode(replaced));
  }
  host.wires.add(wire);
  host.wirePrincipals.set(wire, identity.principal);
  // Lease: each socket owns its own expiry timer in its own request context.
  // When an API key or Project lease extends `conn.expiresAt`, this timer
  // wakes at the prior deadline, sees `conn.expiresAt > Date.now()`, and
  // re-arms itself without another request taking over the timer. A deadline
  // past setTimeout's range also re-arms in steps.
  let expiry: ReturnType<typeof setTimeout> | undefined;
  const armExpiry = () => {
    clearTimeout(expiry);
    if (typeof conn.expiresAt !== "number" || !Number.isFinite(conn.expiresAt)) return;
    const left = conn.expiresAt - Date.now();
    expiry = setTimeout(
      () => {
        if (typeof conn.expiresAt !== "number" || !Number.isFinite(conn.expiresAt)) return;
        if (conn.expiresAt > Date.now()) {
          armExpiry();
          return;
        }
        const error = leaseExpiryError(conn.identity ?? {}, conn.expiresAt);
        void wire.disconnect(admissionCloseCode(error), admissionCloseReason(error));
      },
      Math.max(1, Math.min(left, 2 ** 30)),
    );
  };
  armExpiry();
  const projectLease = host.ensureProjectLease();
  const projectDeadline = host.nextProjectLeaseDeadline();
  if (projectDeadline !== null) projectLease.leaseBound(projectDeadline);
  const renew = terms.renew ?? (() => authenticate(request, host.env));
  const renewal = setInterval(() => {
    void (async () => {
      const renewed = await renew();
      if (conn.closed) return;
      if (renewed.principal !== identity.principal || renewed.canWrite !== identity.canWrite)
        throw new PermissionDenied("Credential changed");
      loadedPageValue(host.plain, "sync host").renew(conn, renewed);
      armExpiry();
      const deadline = host.nextProjectLeaseDeadline();
      if (deadline !== null) projectLease.leaseBound(deadline);
    })().catch((error) => wire.disconnect(admissionCloseCode(error), admissionCode(error)));
  }, 15_000);
  const disconnected = new Promise((resolve) => conn.transport.onClose(resolve));
  const usageSession = new UsageSession({
    ...syncUsage,
    owner: loadedPageValue(host.metadata, "metadata").owner,
    env: host.env,
    ctx: host.ctx,
  });
  usageSession.event("admit");
  conn.transport.onClose((detail) => {
    usageSession.event("close");
    clearTimeout(expiry);
    clearInterval(renewal);
    host.wires.delete(wire);
    host.wirePrincipals.delete(wire);
    if (
      !host.extendingLeases &&
      host.projectLease &&
      host.projectLease.state.name !== "idle" &&
      host.nextProjectLeaseDeadline() === null
    )
      host.projectLease.socketsGone();
    if (host.hibernated.size > 0) void host.scheduleNextAlarm();
    if (presence) {
      host.activity?.prune();
      host.broadcastProfiles();
    }
    const closeCode =
      !detail?.peer &&
      typeof detail?.code === "number" &&
      Number.isSafeInteger(detail.code) &&
      detail.code >= 1000 &&
      detail.code <= 4999
        ? detail.code
        : undefined;
    const closeReason = syncCloseReason(detail);
    logUsage(
      {
        action: "sync.close",
        ...syncUsage,
        latencyMs: Date.now() - started,
        ...(closeCode !== undefined && { closeCode }),
        ...(closeReason && { closeReason, outcome: closeReason }),
      },
      host.env,
    );
  });
  logUsage(
    {
      action: "sync.open",
      ...syncUsage,
      admitted: true,
      outcome: "ok",
      latencyMs: Date.now() - started,
    },
    host.env,
  );
  // A socket outside presence starts no presence, activity or inbox work:
  // it keeps only its lease and its usage session.
  if (presence) {
    host.broadcastProfiles();
    host.broadcastActivity();
    host.broadcastActorSnapshot();
  }
  host.ctx.waitUntil(
    Promise.all([
      disconnected,
      presence && host.contentActivity?.serve(disconnected),
      presence && host.commentInbox?.serve(disconnected),
      projectLease.serve(disconnected),
      usageSession.serve(disconnected),
    ]),
  );
  return socketUpgrade(client);
}
