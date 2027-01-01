import type { DurableObjectState, WebSocket as WorkerSocket } from "@cloudflare/workers-types";
import type { HostEnv } from "./host-env.ts";
import { PagesSecretsError, withPagesSecrets } from "./sts-secrets.ts";
import { isMap } from "../model/view-record.ts";
import { commentsDocumentId } from "./comments-store.ts";
import { logUsage } from "./usage.ts";
import { flushUsage } from "./usage-store.ts";
import { UsageSession } from "./usage-session.ts";
import { revalidateOidcSession, logFailure } from "./auth.ts";
import {
  OIDC_REAUTH_MS,
  SOCKET_JOINED_PREFIX,
  encodeSocketAttachment,
  nextAlarmAt,
  parseSocketAttachment,
  parseStoredJoined,
  socketJoinedKey,
} from "./hibernation.ts";
import { answerPeerClose, hibernatingSocketTransport } from "../sync/wire.ts";
import { type PlainConnection, type PlainSync, transportReason, treeOf } from "./plain-sync.ts";
import { organizationLeases } from "./organization-memberships.ts";
import { PermissionDenied, leaseExpiryError, projectPolicyUnavailable } from "./policy.ts";
import {
  admissionCloseCode,
  admissionCloseReason,
  admissionCode,
  admissionReason,
  logAdmissionDenied,
  withAdmissionReason,
} from "./admission-reasons.ts";
import { PROJECT_LEASE_RETRY_MS, ProjectLease } from "./project-lease.ts";
import { pageAccess, pageState } from "./access.ts";
import { CONTENT_ACTIVITY_INTERVAL_MS, type ContentActivity } from "./content-activity.ts";
import type { PageCardWriter } from "./page-card-writer.ts";
import type { SearchPushWriter } from "./search-push-writer.ts";
import type { CommentInboxWriter } from "./comment-inbox-writer.ts";
import {
  PARENT_ACCESS_EMPTY,
  PROJECT_ACCESS_EMPTY,
  type ParentAccessSnapshot,
  type ParentAccessState,
  type ProjectAccessSnapshot,
  parentAccessStep,
  projectAccessStep,
  resolveInheritedAccess,
} from "./project-access.ts";
import type { PageActivity } from "./page-activity.ts";
import { ACTIVITY_EPOCH_KEY, alarmRetryDelay, syncCloseReason } from "./host-support.ts";
import {
  CARD_DUE_KEY,
  PAGE_ALARM_BACKOFF_KEY,
  type AuthenticatedConnection,
  type HibernatedAttach,
  type HibernatedEntry,
  type PageHostRecord,
  type ProjectAccessResolution,
  type SocketWire,
  loadedPageValue,
} from "./page-host-types.ts";

type CompactIdentity = import("../types/pages.d.ts").PagesCompactIdentity;
type Attachment = import("../types/pages.d.ts").PagesSocketAttachment;

/** Boots the alarm tries for one due card before it gives up. */
const CARD_DUE_TRIES = 3;
type CardDue = { at: number; tries: number };

function assertSocketIdentity(conn: PlainConnection): asserts conn is AuthenticatedConnection {
  if (typeof conn.senderId !== "string" || typeof conn.identity?.principal !== "string")
    throw Error("Authenticated Page socket has no sender or identity");
}

function restoredUsage(
  state: Attachment["usageState"],
): import("./usage-session.ts").UsageSessionState {
  if (state?.name === "open" && typeof state.nextAt === "number")
    return { name: "open", nextAt: state.nextAt };
  return { name: state?.name === "waiting" ? "waiting" : "closed" };
}

export interface PageHibernationHost {
  readonly ctx: DurableObjectState;
  env: HostEnv;
  readonly ready: Promise<void>;
  readonly plain?: PlainSync;
  readonly metadata: PageHostRecord | undefined;
  readonly policyMetadata: PageHostRecord | undefined;
  readonly recoveryBlocked: { code: string; pending: boolean; message: string } | undefined;
  readonly activity?: PageActivity;
  readonly pageCard?: PageCardWriter | null;
  readonly contentActivity?: ContentActivity;
  readonly searchPush?: SearchPushWriter | null;
  readonly commentInbox?: CommentInboxWriter | null;
  readonly commentsUuid?: string;
  readonly wires: Set<SocketWire>;
  readonly wirePrincipals: Map<SocketWire, string>;
  readonly hibernated: Map<WorkerSocket, HibernatedEntry>;
  readonly hibernatedByConn: Map<PlainConnection, HibernatedEntry>;
  readonly projectAccess: ProjectAccessSnapshot | null;
  readonly parentAccess: readonly ParentAccessSnapshot[];
  projectLease?: ProjectLease;
  projectAccessState: ReturnType<typeof projectAccessStep>;
  parentAccessState: ParentAccessState;
  projectAccessResolutions?: WeakMap<object, ProjectAccessResolution>;
  extendingLeases: boolean | undefined;
  cardDueAt?: number | null;
  cardDueTries?: number;
  cardDueWanted?: boolean;
  scheduledAlarmAt: number | null | undefined;
  alarmRetryAt: number | undefined;
  alarmFailures: number | undefined;
  rehydrated: boolean;
  rehydrating: Promise<void> | null;
  storedActivity: { epoch: string; revision: number } | null;
  recordedHibernatedCloses?: WeakSet<WorkerSocket>;
  sweepingAlarmDeadlines?: boolean;
  storageRefusal(): unknown;
  documentReady(): Promise<void>;
  viewStateSettled(): Promise<void>;
  broadcastProfiles(): void;
  broadcastActivity(): void;
  supportsHibernation(): boolean;
  hasOpenSyncSockets(): boolean;
  alarmPass(): Promise<void>;
  cardDuePass(now: number): Promise<void>;
  tablesDueAt(): Promise<number | null>;
  releaseTables(): Promise<void>;
  scheduleNextAlarm(options?: { throwOnError?: boolean }): Promise<void>;
  renewProjectLease(): Promise<number | null>;
  ensureProjectLease(): ProjectLease;
  nextProjectLeaseDeadline(): number | null;
  ensureRehydrated(): Promise<void>;
  armCardDue(now?: number): Promise<void>;
  attachHibernatedSocket(attach: HibernatedAttach): HibernatedEntry;
  persistSocketAttachment(entry?: HibernatedEntry): void;
  projectAccessForCaller(identity?: object | null): ProjectAccessSnapshot | null;
  parentAccessForCaller(identity?: object | null): readonly ParentAccessSnapshot[];
  isInheritedLeaseEnd(deadline: number): boolean;
  resolveProjectAccessFor(
    identity: object,
    metadata: Parameters<typeof resolveInheritedAccess>[1],
  ): Promise<ProjectAccessResolution>;
}

/** Lazily create this Page host's Project lease renewal runner. */
export function ensureProjectLease(host: PageHibernationHost): ProjectLease {
  return (host.projectLease ??= new ProjectLease({
    resolve: () => host.renewProjectLease(),
    onError: (error) => {
      if (!isMap(error) || error.code !== "project_policy_unavailable")
        logFailure(error, "project-lease");
    },
  }));
}

/** Earliest deadline among open browser sockets currently bounded by this
 * Page's cached Project or ancestor access lease, or null when none are. */
export function nextProjectLeaseDeadline(host: PageHibernationHost): number | null {
  if (!host.plain) return null;
  let earliest = null;
  for (const conn of host.plain.host.connections()) {
    if (
      conn.trusted ||
      conn.closed ||
      conn.expiresAt === undefined ||
      !host.isInheritedLeaseEnd(conn.expiresAt)
    )
      continue;
    if (
      admissionReason(
        leaseExpiryError(isMap(conn.identity) ? conn.identity : {}, conn.expiresAt),
      ) !== "project_lease_expired"
    )
      continue;
    earliest = earliest === null ? conn.expiresAt : Math.min(earliest, conn.expiresAt);
  }
  return earliest;
}

/** Re-evaluate open sockets after a settled Project access snapshot update,
 * extending unchanged Project leases and closing revoked sockets at once. */
export function applyProjectAccessUpdate(host: PageHibernationHost): void {
  if (!host.plain) return;
  const { extended, closed } = runExtendLeases(host);
  if (extended > 0) persistHibernatedAttachments(host);
  if (closed > 0) {
    host.activity?.prune();
    host.broadcastProfiles();
  }
  const deadline = host.nextProjectLeaseDeadline();
  if (deadline !== null) host.ensureProjectLease().leaseBound(deadline);
  else if (host.projectLease && host.projectLease.state.name !== "idle")
    host.projectLease.socketsGone();
  if (extended > 0 || closed > 0 || deadline !== null) void host.scheduleNextAlarm();
}

/** Run `plain.extendLeases()` while suppressing per-socket `socketsGone()`
 * checks until the entire batch has updated, so closing one revoked socket
 * cannot disarm renewal for unchanged peers still earlier in the loop. */
function runExtendLeases(host: PageHibernationHost) {
  host.extendingLeases = true;
  try {
    return loadedPageValue(host.plain, "sync host").extendLeases();
  } finally {
    host.extendingLeases = false;
  }
}

/** Refresh this Page's inherited snapshots once for all open sockets bound to
 * them. Throws on transient Project unavailability so existing socket
 * deadlines remain untouched and still fail closed at `valid_until`. When only
 * an ancestor Page is unavailable, sockets the Project admits are renewed, and
 * this throws for a retry while the ancestor lease has room for one. */
export async function renewProjectLease(host: PageHibernationHost): Promise<number | null> {
  const metadata = host.metadata;
  if (!metadata) return null;
  const observed = host.projectAccessState ?? PROJECT_ACCESS_EMPTY;
  const observedParents = host.parentAccessState ?? PARENT_ACCESS_EMPTY;
  const inherited = await resolveInheritedAccess(host.env, metadata);
  if (metadata.owner === host.metadata?.owner && metadata.pageId === host.metadata?.pageId) {
    host.projectAccessState = projectAccessStep(host.projectAccessState ?? PROJECT_ACCESS_EMPTY, {
      observed,
      owner: metadata.owner,
      snapshot: inherited.project,
    });
    if (!inherited.parentsUnavailable)
      host.parentAccessState = parentAccessStep(host.parentAccessState ?? PARENT_ACCESS_EMPTY, {
        observed: observedParents,
        owner: metadata.owner,
        parents: inherited.parents,
      });
  }
  if (!host.plain) return null;
  const { extended, closed } = runExtendLeases(host);
  if (extended > 0) persistHibernatedAttachments(host);
  if (closed > 0) {
    host.activity?.prune();
    host.broadcastProfiles();
  }
  const deadline = host.nextProjectLeaseDeadline();
  const parentsEnd = host.parentAccess[0]?.valid_until;
  if (inherited.parentsUnavailable && deadline !== null && deadline === parentsEnd) {
    // Two retries of room, so the lease runner arms this one and never goes
    // idle while the Project still bounds other sockets.
    if (deadline - Date.now() > 2 * PROJECT_LEASE_RETRY_MS) throw projectPolicyUnavailable();
    // Sockets on the ancestor lease close at its end; keep renewing the rest.
    return host.projectAccess?.valid_until ?? null;
  }
  if (deadline === null && host.projectLease && host.projectLease.state.name !== "idle")
    host.projectLease.socketsGone();
  return deadline;
}

export function supportsHibernation(host: PageHibernationHost): boolean {
  return (
    typeof host.ctx?.acceptWebSocket === "function" &&
    typeof host.ctx?.getWebSockets === "function" &&
    typeof host.ctx?.storage?.setAlarm === "function"
  );
}

export function hasOpenSyncSockets(host: PageHibernationHost): boolean {
  return (
    (host.wires?.size ?? 0) > 0 ||
    (typeof host.ctx?.getWebSockets === "function" &&
      host.ctx.getWebSockets().some((ws) => ws.readyState === WebSocket.OPEN))
  );
}

function isProjectBound(host: PageHibernationHost, conn: PlainConnection): boolean {
  return (
    typeof conn.expiresAt === "number" &&
    host.isInheritedLeaseEnd(conn.expiresAt) &&
    admissionReason(leaseExpiryError(conn.identity ?? {}, conn.expiresAt)) ===
      "project_lease_expired"
  );
}

export function persistSocketAttachment(host: PageHibernationHost, entry?: HibernatedEntry): void {
  if (!entry || entry.conn.closed) return;
  const fields = {
    senderId: entry.conn.senderId,
    started: entry.started,
    expiresAt: entry.conn.expiresAt,
    reauthAt: entry.reauthAt,
    projectBound: isProjectBound(host, entry.conn),
    joined: [...entry.joined],
    features: entry.conn.features,
    formats: entry.conn.formats,
    access: entry.conn.access,
    identity: entry.conn.identity,
    sessionCheck: entry.sessionCheck,
    usageState: entry.usageSession.state,
    pageId: host.metadata?.pageId,
    ...(entry.conn.stateFrames !== undefined && { stateFrames: entry.conn.stateFrames }),
  };
  let attachment = entry.joinedStored ? null : encodeSocketAttachment(fields);
  if (!attachment) {
    // The joined documents no longer fit: keep them in storage instead, so
    // the socket keeps hibernating and its subscriptions survive eviction.
    attachment = encodeSocketAttachment({ ...fields, joinedStored: true });
    if (attachment && !entry.joinedStored) {
      entry.joinedStored = true;
      storeSocketJoined(host, entry);
    }
  }
  if (!attachment) {
    // Even without its documents the attachment outgrew the 2 KiB cap: close
    // with a retryable code so the client reconnects cleanly instead of
    // drifting with stale deadlines after eviction.
    void entry.wire.disconnect(4503, "temporarily_unavailable");
    return;
  }
  try {
    entry.ws.serializeAttachment(attachment);
  } catch {
    /* Socket already closed or detached. */
  }
}

/** Write a version 2 socket's joined documents under `socketJoinedKey`. A
 * write that fails closes the socket with a retryable code: after eviction
 * the host could not restore its subscriptions. */
function storeSocketJoined(host: PageHibernationHost, entry: HibernatedEntry): void {
  const reconnect = () => void entry.wire.disconnect(4503, "temporarily_unavailable");
  if (host.storageRefusal()) return reconnect();
  host.ctx.storage.put(socketJoinedKey(entry.conn.senderId), [...entry.joined]).catch(reconnect);
}

function persistHibernatedAttachments(host: PageHibernationHost): void {
  for (const entry of Array.from(host.hibernated.values())) host.persistSocketAttachment(entry);
}

export function recordSocketJoined(
  host: PageHibernationHost,
  conn: PlainConnection,
  doc: Pick<import("../sync/host.ts").HostDocument, "id">,
): void {
  const entry = host.hibernatedByConn.get(conn);
  if (!entry || !doc?.id || entry.joined.has(doc.id)) return;
  entry.joined.add(doc.id);
  if (entry.joinedStored) storeSocketJoined(host, entry);
  else host.persistSocketAttachment(entry);
}

/** Read CARD_DUE_KEY once. */
async function loadCardDue(host: PageHibernationHost): Promise<number | null> {
  if (host.cardDueAt === undefined) {
    const stored = await host.ctx.storage.get<CardDue>(CARD_DUE_KEY);
    const tries = stored?.tries;
    host.cardDueTries = typeof tries === "number" && Number.isFinite(tries) ? tries : 0;
    host.cardDueAt ??=
      typeof stored?.at === "number" && Number.isFinite(stored.at) ? stored.at : null;
  }
  return host.cardDueAt;
}

/** Store the due card, `tries` boots already failed for it. */
async function storeCardDue(host: PageHibernationHost, at: number, tries: number): Promise<void> {
  await host.ctx.storage.put(CARD_DUE_KEY, { at, tries } satisfies CardDue);
  host.cardDueAt = at;
  host.cardDueTries = tries;
  await host.scheduleNextAlarm();
}

/** From a live request: when content changed or the Page was created
 * since, make the JSON card due one content window from now, unless one
 * is due already. The Page's alarm writes it then (cardDuePass), with no
 * request or socket open. While one is, its content flush writes the card
 * first, and the alarm finds the hash unchanged. */
export async function armCardDue(host: PageHibernationHost, now = Date.now()): Promise<void> {
  if (!host.cardDueWanted || !host.pageCard) return;
  if (host.storageRefusal() || !host.supportsHibernation()) return;
  host.cardDueWanted = false;
  try {
    if ((await loadCardDue(host)) !== null) return;
    await storeCardDue(host, now + CONTENT_ACTIVITY_INTERVAL_MS, 0);
  } catch (error) {
    // Not armed: the next live request tries again.
    host.cardDueWanted = true;
    throw error;
  }
}

/** From the alarm: write the JSON card if it is due. A change after this
 * arms the next one. A Page that isn't active is skipped without a boot. A
 * boot that fails is tried again a window later, CARD_DUE_TRIES times in
 * all, so a Page that can't boot (a format this build doesn't read) isn't
 * woken on every alarm. */
export async function cardDuePass(host: PageHibernationHost, now: number): Promise<void> {
  const due = await loadCardDue(host);
  if (due === null || due > now) return;
  const tries = host.cardDueTries ?? 0;
  // Null before the delete, so an arm that runs meanwhile stores the next
  // card after it rather than finding this one still due.
  host.cardDueAt = null;
  try {
    await host.ctx.storage.delete(CARD_DUE_KEY);
  } catch (error) {
    // The record stays; hold it a window, so a failing store isn't
    // retried at once and the card isn't forgotten until eviction.
    host.cardDueAt ??= now + CONTENT_ACTIVITY_INTERVAL_MS;
    await host.scheduleNextAlarm();
    throw error;
  }
  if (host.metadata && pageState(host.metadata) !== "active") return;
  try {
    await host.documentReady();
  } catch (error) {
    if (tries + 1 < CARD_DUE_TRIES && host.cardDueAt === null)
      await storeCardDue(host, now + CONTENT_ACTIVITY_INTERVAL_MS, tries + 1).catch(() => {
        // Left wanted, so the next request arms it again.
        host.cardDueWanted = true;
      });
    throw error;
  }
  if (pageState(host.metadata) !== "active") return;
  host.pageCard?.request();
  host.pageCard?.pump();
}

export async function scheduleNextAlarm(
  host: PageHibernationHost,
  { throwOnError = false } = {},
): Promise<void> {
  if (!host.supportsHibernation() || host.storageRefusal()) return;
  // An evicted host reads its due card back first, so the alarm it armed
  // before eviction isn't deleted as having nothing to wake for.
  // A failed read keeps the cached time: scheduling stays best effort.
  if (host.pageCard !== null)
    await loadCardDue(host).catch((error) => logFailure(error, "page-card"));
  if (host.alarmRetryAt !== undefined) {
    await scheduleAlarmAt(host, nextAlarmDuringBackoff(host, host.alarmRetryAt), throwOnError);
    return;
  }
  const sockets = [];
  for (const entry of host.hibernated.values()) {
    if (entry.conn.closed) continue;
    sockets.push({
      closed: false,
      driver: entry.conn.identity?.driver,
      usageState: entry.usageSession.state,
      reauthAt: entry.reauthAt,
      expiresAt: entry.conn.expiresAt,
    });
  }
  const tablesAt = await host.tablesDueAt();
  const next = nextAlarmAt({
    sockets,
    projectLeaseState: host.projectLease?.state ?? null,
    cardDueAt: host.cardDueAt ?? null,
    now: Date.now(),
  });
  const target = tablesAt === null ? next : Math.min(tablesAt, next ?? tablesAt);
  await scheduleAlarmAt(host, target, throwOnError);
}

async function scheduleAlarmAt(
  host: PageHibernationHost,
  target: number | null,
  throwOnError: boolean,
): Promise<void> {
  if (target === null) {
    if (host.scheduledAlarmAt !== null) {
      host.scheduledAlarmAt = null;
      try {
        await host.ctx.storage.deleteAlarm?.();
      } catch (error) {
        host.scheduledAlarmAt = undefined;
        if (throwOnError) throw error;
      }
    }
    return;
  }
  if (target !== host.scheduledAlarmAt) {
    host.scheduledAlarmAt = target;
    try {
      await host.ctx.storage.setAlarm(target);
    } catch (error) {
      host.scheduledAlarmAt = undefined;
      if (throwOnError) throw error;
    }
  }
}

/** Fill in `joined` for each version 2 attachment in `parsed` from its
 * `socketJoinedKey`, in place. A socket whose list is missing or malformed
 * is closed with a retryable code and dropped from `parsed`: its
 * subscriptions can't be restored. Then delete stored lists that no open
 * socket names, left by a close the host never saw. */
async function restoreStoredJoined(
  host: PageHibernationHost,
  parsed: HibernatedAttach[],
): Promise<void> {
  if (host.storageRefusal()) return;
  for (let i = parsed.length - 1; i >= 0; i--) {
    const { ws, att } = parsed[i];
    if (!att.joinedStored) continue;
    const joined = parseStoredJoined(
      await host.ctx.storage.get(socketJoinedKey(att.senderId)).catch(() => null),
    );
    if (joined) {
      att.joined = joined;
      continue;
    }
    parsed.splice(i, 1);
    try {
      ws.close(4503, "temporarily_unavailable");
    } catch {
      /* Already closed. */
    }
  }
  const stored = await host.ctx.storage
    .list({ prefix: SOCKET_JOINED_PREFIX })
    .catch(() => new Map<string, unknown>());
  const named = new Set(parsed.map(({ att }) => att.senderId));
  for (const entry of host.hibernated.values()) named.add(entry.conn.senderId);
  const orphans = [...stored.keys()].filter(
    (key) => !named.has(key.slice(SOCKET_JOINED_PREFIX.length)),
  );
  if (orphans.length) await host.ctx.storage.delete(orphans).catch(() => {});
}

/** Restore surviving hibernated WebSockets once per cold Durable Object wake. */
export function ensureRehydrated(host: PageHibernationHost): Promise<void> {
  if (host.rehydrated || typeof host.ctx?.getWebSockets !== "function") return Promise.resolve();
  if (host.rehydrating) return host.rehydrating;
  const run = (async () => {
    const sockets = host.ctx.getWebSockets();
    if (!sockets.length) {
      host.rehydrated = true;
      return;
    }
    // Preserve activity epoch across eviction and advance revision strictly
    // past any previously broadcast snapshot so open tabs keep accepting
    // agent progress and presence updates without reconnecting.
    if (!host.storageRefusal()) {
      const storedActivity = await host.ctx.storage
        .get<{ epoch: string; revision: number }>(ACTIVITY_EPOCH_KEY)
        .catch(() => null);
      if (storedActivity?.epoch) {
        const nextRevision = Math.max((storedActivity.revision ?? 0) + 1, Date.now());
        host.storedActivity = { epoch: storedActivity.epoch, revision: nextRevision };
        if (host.activity) {
          host.activity.epoch = storedActivity.epoch;
          host.activity.revision = nextRevision;
        }
        await host.ctx.storage.put(ACTIVITY_EPOCH_KEY, host.storedActivity).catch(() => {});
      }
    }
    const parsed = [];
    let needsProject = false;
    for (const ws of sockets) {
      if (ws.readyState !== WebSocket.OPEN || host.hibernated.has(ws)) continue;
      let raw = null;
      try {
        raw = ws.deserializeAttachment?.();
      } catch {
        raw = null;
      }
      const att = parseSocketAttachment(raw);
      if (!att) {
        try {
          ws.close(4503, "temporarily_unavailable");
        } catch {
          /* Already closed. */
        }
        continue;
      }
      if (att.projectBound || (host.metadata && att.identity.principal !== host.metadata.owner))
        needsProject = true;
      parsed.push({ ws, att });
    }
    await restoreStoredJoined(host, parsed);
    let projectFailed = false;
    let parentsFailed = false;
    if (
      needsProject &&
      host.projectAccess === null &&
      host.parentAccess.length === 0 &&
      host.metadata
    ) {
      const observed = host.projectAccessState ?? PROJECT_ACCESS_EMPTY;
      const observedParents = host.parentAccessState ?? PARENT_ACCESS_EMPTY;
      try {
        const inherited = await resolveInheritedAccess(host.env, host.metadata);
        host.projectAccessState = projectAccessStep(
          host.projectAccessState ?? PROJECT_ACCESS_EMPTY,
          { observed, owner: host.metadata.owner, snapshot: inherited.project },
        );
        parentsFailed = inherited.parentsUnavailable === true;
        if (!parentsFailed)
          host.parentAccessState = parentAccessStep(host.parentAccessState ?? PARENT_ACCESS_EMPTY, {
            observed: observedParents,
            owner: host.metadata.owner,
            parents: inherited.parents,
          });
      } catch (error) {
        if (!isMap(error) || error.code !== "project_policy_unavailable") throw error;
        projectFailed = true;
      }
    }
    let restored = 0;
    for (const { ws, att } of parsed) {
      if (ws.readyState !== WebSocket.OPEN) continue;
      // Without the ancestors, a socket that needed them would look revoked.
      // Its access is unknown, so it closes with the retryable reason.
      const unknown =
        parentsFailed &&
        pageAccess(enforcedMetadata(host, att.identity), att.identity).role !== att.access.role;
      if ((projectFailed && att.projectBound) || unknown) {
        try {
          ws.close(4503, "project_lease_expired");
        } catch {
          /* Already closed. */
        }
        continue;
      }
      host.attachHibernatedSocket({ ws, att, rehydrated: true });
      restored++;
    }
    if (host.plain && host.hibernated.size > 0) {
      const { extended, closed } = runExtendLeases(host);
      if (extended > 0) persistHibernatedAttachments(host);
      if (closed > 0) {
        host.activity?.prune();
        host.broadcastProfiles();
      }
    }
    // Broadcast the fresh activity snapshot (preserved epoch, higher
    // revision) so open tabs clear any expired pre-eviction progress.
    if (restored > 0 && host.hibernated.size > 0) host.broadcastActivity();
    const deadline = host.nextProjectLeaseDeadline();
    if (deadline !== null) host.ensureProjectLease().leaseBound(deadline);
    host.rehydrated = true;
    await host.scheduleNextAlarm();
  })();
  host.rehydrating = run;
  const clear = () => {
    if (host.rehydrating === run) host.rehydrating = null;
  };
  void run.then(clear, clear);
  return run;
}

/** Register a hibernatable OIDC WebSocket (freshly accepted or rehydrated on
 * cold wake) with PlainSync, usage tracking, and close cleanup. */
export function attachHibernatedSocket(
  host: PageHibernationHost,
  { ws, att, labels = {}, rehydrated = false }: HibernatedAttach,
): HibernatedEntry {
  const controller = hibernatingSocketTransport(ws, {
    onRejected: (reason) =>
      logAdmissionDenied(
        withAdmissionReason(
          Object.assign(new Error("Unsupported sync frame"), { status: 400 }),
          transportReason(reason),
        ),
        { stage: "native", identity: att.identity },
      ),
  });
  const conn = rehydrated
    ? loadedPageValue(host.plain, "sync host").rehydrate(controller.transport, {
        identity: att.identity,
        senderId: att.senderId,
        features: att.features,
        formats: att.formats,
        access: att.access,
        expiresAt: att.expiresAt,
        joined: att.joined,
        stateFrames: att.stateFrames ?? false,
      })
    : loadedPageValue(host.plain, "sync host").accept(ws, att.identity, {
        features: att.features,
        formats: att.formats,
        senderId: att.senderId,
        transport: controller.transport,
        stateFrames: att.stateFrames ?? false,
      });
  assertSocketIdentity(conn);
  const wire = {
    disconnect: async (code?: number, reason?: string) =>
      conn.transport.close(code ?? 1000, reason ?? "Disconnected"),
  };
  conn.wire = wire;
  const syncUsage = {
    surface: "browser-sync" as const,
    identity: att.identity,
    labels,
    pageId: host.metadata?.pageId ?? att.pageId,
  };
  const usageSession = new UsageSession({
    ...syncUsage,
    owner: host.metadata?.owner,
    env: host.env,
    ctx: host.ctx,
  });
  if (rehydrated) usageSession.state = restoredUsage(att.usageState);
  else usageSession.event("admit");
  const entry = {
    ws,
    wire,
    conn,
    controller,
    started: att.started,
    reauthAt: att.reauthAt,
    joined: new Set(att.joined ?? []),
    joinedStored: att.joinedStored === true,
    sessionCheck: att.sessionCheck,
    usageSession,
    syncUsage,
  };
  host.wires.add(wire);
  host.wirePrincipals.set(wire, att.identity.principal);
  host.hibernated.set(ws, entry);
  host.hibernatedByConn.set(conn, entry);
  conn.transport.onClose((detail) => {
    markHibernatedCloseRecorded(host, ws);
    usageSession.event("close");
    flushUsage(host.env, host.ctx);
    host.hibernated.delete(ws);
    host.hibernatedByConn.delete(conn);
    if (entry.joinedStored && !host.storageRefusal())
      void host.ctx.storage.delete(socketJoinedKey(conn.senderId)).catch(() => {});
    host.wires.delete(wire);
    host.wirePrincipals.delete(wire);
    if (
      !host.extendingLeases &&
      host.projectLease &&
      host.projectLease.state.name !== "idle" &&
      host.nextProjectLeaseDeadline() === null
    )
      host.projectLease.socketsGone();
    host.activity?.prune();
    host.broadcastProfiles();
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
        latencyMs: Date.now() - entry.started,
        ...(closeCode !== undefined && { closeCode }),
        ...(closeReason && { closeReason, outcome: closeReason }),
      },
      host.env,
    );
    if (!host.sweepingAlarmDeadlines) void host.scheduleNextAlarm();
  });
  return entry;
}

export async function webSocketMessage(
  host: PageHibernationHost,
  ws: WorkerSocket,
  message: string | ArrayBuffer,
): Promise<void> {
  await host.ready;
  await host.documentReady();
  await host.ensureRehydrated();
  const entry = host.hibernated.get(ws);
  if (!entry) {
    try {
      ws.close(4503, "temporarily_unavailable");
    } catch {
      /* Already closed. */
    }
    return;
  }
  if (ws.readyState !== WebSocket.OPEN) return;
  const frame = entry.controller.deliverMessage(message);
  host.contentActivity?.pump();
  host.searchPush?.pump();
  // Starts a pass that waits from before this frame: a retry that is due,
  // or a request no live request has pumped. The pass this frame's own
  // comment asks for starts after the frame settles, below.
  host.commentInbox?.pump();
  flushUsage(host.env, host.ctx);
  await host.scheduleNextAlarm();
  if (frame?.t === "state") await host.viewStateSettled();
  await pumpAfterSyncFrame(host, frame);
  // The frame's change was observed once it settled, above.
  await host.armCardDue().catch((error) => logFailure(error, "page-card"));
}

/** A hibernated socket has no resident serve loop. Its change listener
 * records work when the sync host applies the queued frame. Start that
 * work on the live message handler after the document queue settles. */
export async function pumpAfterSyncFrame(
  host: PageHibernationHost,
  frame?: import("../sync/wire.ts").WireFrame,
): Promise<void> {
  if (frame?.t !== "sync") return;
  const content = host.metadata?.documentId;
  if (host.contentActivity && content && frame.doc === treeOf(content)) {
    await loadedPageValue(host.plain, "sync host").settled(content);
    host.contentActivity?.pump();
    return;
  }
  if (!host.commentInbox || !host.commentsUuid) return;
  const comments = commentsDocumentId(host.commentsUuid);
  if (frame.doc !== treeOf(comments)) return;
  await loadedPageValue(host.plain, "sync host").settled(comments);
  host.commentInbox?.pump();
}

function markHibernatedCloseRecorded(host: PageHibernationHost, ws: WorkerSocket): void {
  (host.recordedHibernatedCloses ??= new WeakSet()).add(ws);
  try {
    ws.serializeAttachment(null);
  } catch {
    /* The socket is already detached. */
  }
}

export async function webSocketClose(
  host: PageHibernationHost,
  ws: WorkerSocket,
  code: number,
  reason: string,
): Promise<void> {
  // Before the boot, so a slow or failed one can't hold the peer's socket open.
  answerPeerClose(ws, code, reason);
  await host.ready;
  const entry = host.hibernated.get(ws);
  if (entry) {
    entry.controller.deliverClose(code, reason);
    return;
  }
  if (host.recordedHibernatedCloses?.has(ws)) return;
  let att = null;
  try {
    att = parseSocketAttachment(ws.deserializeAttachment?.());
  } catch {
    /* The socket is already detached. */
  }
  if (att) recordUnattachedSocketClose(host, ws, att, Date.now(), "client_close");
  if (!host.hasOpenSyncSockets()) {
    host.scheduledAlarmAt = undefined;
    await host.scheduleNextAlarm();
  }
}

function recordUnattachedSocketClose(
  host: PageHibernationHost,
  ws: WorkerSocket,
  att: Attachment,
  at: number,
  closeReason: string,
  closeCode?: number,
): void {
  if (host.recordedHibernatedCloses?.has(ws)) return;
  markHibernatedCloseRecorded(host, ws);
  const syncUsage = {
    surface: "browser-sync",
    identity: att.identity,
    labels: {},
    pageId: host.metadata?.pageId ?? att.pageId,
  };
  const usageSession = new UsageSession({
    ...syncUsage,
    owner: host.metadata?.owner,
    env: host.env,
    ctx: host.ctx,
    now: () => at,
  });
  usageSession.state = restoredUsage(att.usageState);
  usageSession.event("close");
  logUsage(
    {
      action: "sync.close",
      ...syncUsage,
      latencyMs: at - att.started,
      closeCode,
      closeReason,
      outcome: closeReason,
      now: new Date(at),
    },
    host.env,
  );
  flushUsage(host.env, host.ctx);
}

export async function webSocketError(host: PageHibernationHost, ws: WorkerSocket): Promise<void> {
  await host.ready;
  if (!host.rehydrated && host.hibernated.size === 0 && host.ctx.getWebSockets?.().length === 0) {
    host.scheduledAlarmAt = undefined;
    await host.scheduleNextAlarm();
    return;
  }
  await host.documentReady();
  await host.ensureRehydrated();
  host.hibernated.get(ws)?.controller.deliverError();
}

/** During backoff only authorization deadlines may wake the host before the retry. */
function nextAlarmDuringBackoff(
  host: PageHibernationHost,
  retryAt: number,
  closeBy?: number,
): number {
  const now = Date.now();
  let nextAt = retryAt;
  const due = (reauthAt = Infinity, expiresAt = Infinity) => {
    const deadline = Math.min(reauthAt, expiresAt);
    if (closeBy !== undefined && deadline <= closeBy) return true;
    nextAt = Math.min(nextAt, deadline);
    return false;
  };
  for (const entry of host.hibernated.values()) {
    if (
      !entry.conn.closed &&
      entry.ws.readyState === WebSocket.OPEN &&
      due(entry.reauthAt, entry.conn.expiresAt)
    ) {
      void entry.wire.disconnect(4503, "temporarily_unavailable");
    }
  }
  // A cold object has not restored its sockets. Use the persisted deadlines
  // without rehydrating (which would resume sync without a valid keyring).
  for (const ws of host.ctx.getWebSockets?.() ?? []) {
    if (ws.readyState !== WebSocket.OPEN || host.hibernated.has(ws)) continue;
    let attachment = null;
    try {
      attachment = parseSocketAttachment(ws.deserializeAttachment?.());
    } catch {
      // An unreadable attachment cannot establish an authorization deadline.
    }
    if (attachment ? !due(attachment.reauthAt, attachment.expiresAt) : closeBy === undefined)
      continue;
    if (attachment)
      recordUnattachedSocketClose(host, ws, attachment, now, "temporarily_unavailable", 4503);
    try {
      ws.close(4503, "temporarily_unavailable");
    } catch {
      /* Already closed. */
    }
  }
  if (typeof host.cardDueAt === "number") nextAt = Math.min(nextAt, host.cardDueAt);
  return Math.max(now, nextAt);
}

function sweepAlarmDeadlines(host: PageHibernationHost, retryAt: number, closeBy: number): number {
  host.sweepingAlarmDeadlines = true;
  try {
    return nextAlarmDuringBackoff(host, retryAt, closeBy);
  } finally {
    host.sweepingAlarmDeadlines = false;
  }
}

/** Unified Durable Object alarm driving dwell ticks (`page.read`/`page.visit`),
 * Project safety-net lease renewal, periodic 60 s OIDC and organization
 * membership re-checks, and fail-closed expiry without resident timers. */
export async function alarm(host: PageHibernationHost): Promise<void> {
  host.scheduledAlarmAt = undefined;
  await host.ready;
  // A deleted Page has no sockets or card. All it can owe is telling its live
  // tables (page-tables.ts), until none is left.
  if (host.metadata && pageState(host.metadata) === "deleted") {
    const at = await host.tablesDueAt();
    if (at === null) return;
    // The next try is armed first, so a failure here doesn't end them.
    await scheduleAlarmAt(host, at, true);
    await host.releaseTables();
    if ((await host.tablesDueAt()) === null) await scheduleAlarmAt(host, null, true);
    return;
  }
  // Before the socket work and its backoff: a due card needs neither.
  try {
    await host.cardDuePass(Date.now());
  } catch (error) {
    logFailure(error, "page-card");
  }
  if (host.alarmRetryAt !== undefined) {
    const now = Date.now();
    if (now < host.alarmRetryAt) {
      await scheduleAlarmAt(host, sweepAlarmDeadlines(host, host.alarmRetryAt, now), true);
      return;
    }
    await host.ctx.storage.delete(PAGE_ALARM_BACKOFF_KEY);
    host.alarmRetryAt = undefined;
  }
  if (!host.hasOpenSyncSockets()) {
    host.alarmFailures = 0;
    return;
  }
  try {
    host.env = await withPagesSecrets(host.env);
    await host.alarmPass();
    host.alarmFailures = 0;
  } catch (error) {
    logFailure(error, "page-alarm");
    // Only this alarm checks the open sockets' leases and sessions, and the
    // runtime stops retrying a failing one after a few tries. Arm the next
    // try here, backing off, for as long as sockets stay open. If arming
    // fails too, throw, so the runtime's own retries are left.
    const failures = (host.alarmFailures ?? 0) + 1;
    host.alarmFailures = failures;
    const retryAt = Date.now() + alarmRetryDelay(failures);
    host.alarmRetryAt = retryAt;
    if (error instanceof PagesSecretsError) sweepAlarmDeadlines(host, retryAt, retryAt);
    host.scheduledAlarmAt = retryAt;
    try {
      await host.ctx.storage.transaction(async (txn) => {
        await txn.put(PAGE_ALARM_BACKOFF_KEY, { at: retryAt, failures });
        await txn.setAlarm(retryAt);
      });
    } catch {
      host.scheduledAlarmAt = undefined;
      host.alarmRetryAt = undefined;
      throw error;
    }
  }
}

/** One alarm's work, in order: dwell ticks, Project lease renewal, session
 * and organization re-checks, expiry, then the next wake. */
export async function alarmPass(host: PageHibernationHost): Promise<void> {
  await host.documentReady();
  await host.ensureRehydrated();
  const now = Date.now();

  // 1. Browser dwell ticks (30 s `page.read` / `page.visit`, then daily).
  for (const entry of Array.from(host.hibernated.values())) {
    if (entry.conn.closed) continue;
    if (
      entry.conn.identity?.driver === "Browser" &&
      entry.usageSession.state.name === "open" &&
      entry.usageSession.state.nextAt <= now
    ) {
      entry.usageSession.event("tick");
      host.persistSocketAttachment(entry);
    }
  }
  flushUsage(host.env, host.ctx);

  // 2. Project safety-net lease renewal (one shared lookup for all sockets).
  if (
    host.projectLease &&
    host.projectLease.state.name === "armed" &&
    host.projectLease.state.at <= now
  ) {
    await host.projectLease.tick(now);
    persistHibernatedAttachments(host);
  }

  // 3. Periodic 60 s OIDC session and organization membership re-checks
  // (deduplicated per session lookup + origin and per principal).
  type CheckedSession = Awaited<ReturnType<typeof revalidateOidcSession>>;
  const oidcChecks = new Map<
    string,
    Promise<{ ok: true; result: CheckedSession } | { ok: false; error: unknown }>
  >();
  const orgChecks = new Map<string, ReturnType<typeof organizationLeases>>();
  for (const entry of Array.from(host.hibernated.values())) {
    if (
      entry.conn.closed ||
      entry.reauthAt === undefined ||
      !Number.isFinite(entry.reauthAt) ||
      entry.reauthAt > now
    )
      continue;
    const first = entry.sessionCheck.entries[0];
    const key = `${first.kid}:${first.id}:${entry.sessionCheck.origin}`;
    if (!oidcChecks.has(key))
      oidcChecks.set(
        key,
        revalidateOidcSession(entry.sessionCheck, host.env, now).then(
          (result) => ({ ok: true as const, result }),
          (error: unknown) => ({ ok: false as const, error }),
        ),
      );
    const outcome = await loadedPageValue(oidcChecks.get(key), "OIDC session check");
    if (entry.conn.closed) continue;
    if (!outcome.ok) {
      void entry.wire.disconnect(admissionCloseCode(outcome.error), admissionCode(outcome.error));
      continue;
    }
    const checked = outcome.result;
    if (
      checked.principal !== entry.conn.identity.principal ||
      checked.canWrite !== entry.conn.identity.canWrite
    ) {
      const denied = new PermissionDenied("Credential changed");
      void entry.wire.disconnect(admissionCloseCode(denied), admissionCode(denied));
      continue;
    }
    // Refresh organization leases from D1 so directory removals close
    // hibernated sockets within the same 60 s alarm window.
    const orgKey = `${entry.conn.identity.principal}:${checked.expiresAt}`;
    if (!orgChecks.has(orgKey)) {
      const baseIdentity = {
        ...entry.conn.identity,
        canWrite: checked.canWrite,
        expiresAt: checked.expiresAt,
      };
      orgChecks.set(orgKey, organizationLeases(host.env, baseIdentity, now));
    }
    let nextOrgs;
    try {
      nextOrgs = await loadedPageValue(orgChecks.get(orgKey), "organization lease check");
    } catch (error) {
      if (!entry.conn.closed)
        void entry.wire.disconnect(admissionCloseCode(error), admissionCode(error));
      continue;
    }
    if (entry.conn.closed) continue;
    const nextIdentity = Object.freeze({
      ...entry.conn.identity,
      expiresAt: checked.expiresAt,
      organizations: nextOrgs.length ? Object.freeze(nextOrgs) : undefined,
    });
    if (!loadedPageValue(host.plain, "sync host").refreshIdentity(entry.conn, nextIdentity))
      continue;
    entry.reauthAt = now + OIDC_REAUTH_MS;
    host.persistSocketAttachment(entry);
  }

  // 4. Fail-closed expiry enforcement for every open hibernated socket.
  const checkAt = Date.now();
  for (const entry of Array.from(host.hibernated.values())) {
    if (entry.conn.closed) continue;
    if (
      typeof entry.conn.expiresAt === "number" &&
      Number.isFinite(entry.conn.expiresAt) &&
      entry.conn.expiresAt <= checkAt
    ) {
      const error = leaseExpiryError(entry.conn.identity, entry.conn.expiresAt);
      void entry.wire.disconnect(admissionCloseCode(error), admissionCloseReason(error));
    }
  }

  // 5. Schedule the next earliest alarm; propagate write failures so the
  // runtime retries the alarm instead of silently stopping maintenance.
  await host.scheduleNextAlarm({ throwOnError: true });
}

/** The Project access resolved for each identity, keyed by that identity:
 * the raw answer of resolveInheritedAccess for that owner and Page, before
 * projectAccessStep and parentAccessStep weigh it. `snapshot` is null when the
 * read failed or settled outside a Project. Only the
 * request that holds the identity can look it up, and the entry goes with
 * the identity. */
function resolvedProjectAccess(host: PageHibernationHost) {
  return (host.projectAccessResolutions ??= new WeakMap());
}

/** Resolve the inherited access for `identity` on `metadata` and record it
 * for this request. `unavailable` means the placement or Project could not be
 * read, so nothing inherited holds; `parentsUnavailable` means only an
 * ancestor Page could not be, so `snapshot` holds and `parents` is empty. */
export async function resolveProjectAccessFor(
  host: PageHibernationHost,
  identity: object,
  metadata: Parameters<typeof resolveInheritedAccess>[1],
): Promise<ProjectAccessResolution> {
  let snapshot: ProjectAccessSnapshot | null = null;
  let parents: ParentAccessSnapshot[] = [];
  let scan: string | undefined;
  let unavailable = false;
  let parentsUnavailable = false;
  try {
    const inherited = await resolveInheritedAccess(host.env, metadata);
    parentsUnavailable = inherited.parentsUnavailable === true;
    snapshot = inherited.project;
    parents = inherited.parents;
    scan = inherited.scan;
  } catch (error) {
    if (!isMap(error) || error.code !== "project_policy_unavailable")
      logFailure(error, "project-access");
    unavailable = true;
  }
  const resolved: ProjectAccessResolution = {
    owner: metadata?.owner,
    pageId: metadata?.pageId,
    snapshot,
    parents,
    ...(scan && { scan }),
    unavailable,
    ...(parentsUnavailable && { parentsUnavailable }),
  };
  resolvedProjectAccess(host).set(identity, resolved);
  return resolved;
}

/** Whether a refusal for `identity` should say to try again: this request
 * could not read the Page's inherited policy (Project or ancestor Page), and
 * the last settled snapshot this host held, expired or not, admits the caller.
 * Anyone else is refused as for a missing Page, so an outage reveals nothing
 * to a stranger. A host with no settled snapshot (a cold one) refuses everyone
 * that way. */
export function projectUnavailable(host: PageHibernationHost, identity?: object | null): boolean {
  const resolved = identity && resolvedProjectAccess(host).get(identity);
  if (!resolved?.unavailable && !resolved?.parentsUnavailable) return false;
  // With only ancestors unread, this request's own Project answer is settled
  // and may already show the caller removed.
  const knownProject = resolved.unavailable ? host.projectAccessState?.snapshot : resolved.snapshot;
  const knownParents = host.parentAccessState?.parents;
  if (!knownProject && (!knownParents || knownParents.length === 0)) return false;
  const metadata = host.policyMetadata ?? host.metadata;
  return pageAccess(
    {
      ...metadata,
      ...(knownProject ? { projectAccess: { ...knownProject, valid_until: Infinity } } : {}),
      ...(knownParents?.length
        ? {
            parentAccess: knownParents.map((ancestor) => ({
              ...ancestor,
              valid_until: Infinity,
            })),
          }
        : {}),
    },
    identity,
  ).canRead;
}

/** Whether this request could not read all of the inherited policy `identity`
 * is decided against. The caller's role is then a floor: a grant the unread
 * Project or ancestor Page holds may exceed it. */
export function inheritedPartial(host: PageHibernationHost, identity?: object | null): boolean {
  const resolved = identity && resolvedProjectAccess(host).get(identity);
  return Boolean(resolved && (resolved.unavailable || resolved.parentsUnavailable));
}

/** The record the policy enforces for `identity`: the host record with the
 * Project and ancestor snapshots that caller is decided against. */
export function enforcedMetadata(
  host: PageHibernationHost,
  identity?: Partial<CompactIdentity> | null,
) {
  const metadata = {
    ...(host.policyMetadata ?? host.metadata),
    projectAccess: host.projectAccessForCaller(identity),
    parentAccess: host.parentAccessForCaller(identity),
  };
  return host.recoveryBlocked ? { ...metadata, recoveryBlocked: true } : metadata;
}

/** The Project snapshot `identity` is decided against. A caller whose own
 * read of inherited policy did not finish gets none: the shared snapshot was
 * settled for other callers and may predate this caller's removal. */
export function projectAccessForCaller(
  host: PageHibernationHost,
  identity?: object | null,
): ProjectAccessSnapshot | null {
  const resolved = identity && resolvedProjectAccess(host).get(identity);
  if (resolved?.listing) return resolved.snapshot;
  return resolved?.unavailable ? null : host.projectAccess;
}

/** The ancestor Page snapshots `identity` is decided against. */
export function parentAccessForCaller(
  host: PageHibernationHost,
  identity?: object | null,
): readonly ParentAccessSnapshot[] {
  const resolved = identity && resolvedProjectAccess(host).get(identity);
  if (resolved?.listing) return resolved.parents;
  return resolved?.unavailable || resolved?.parentsUnavailable ? [] : host.parentAccess;
}

/** The Project access for `identity` on `metadata`: what `identify`
 * resolved for it in this request when that was for the same owner and
 * Page, otherwise a new resolution. A failed resolution is null either way. */
export async function projectAccessFor(
  host: PageHibernationHost,
  identity: object,
  metadata: Parameters<typeof resolveInheritedAccess>[1],
): Promise<ProjectAccessSnapshot | null> {
  const resolved = resolvedProjectAccess(host).get(identity);
  if (resolved && resolved.owner === metadata?.owner && resolved.pageId === metadata?.pageId)
    return resolved.snapshot;
  return (await host.resolveProjectAccessFor(identity, metadata)).snapshot;
}
