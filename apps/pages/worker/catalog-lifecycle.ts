import type { DurableObjectStorage } from "@cloudflare/workers-types";
import { deriveLocation } from "../model/location.ts";
import type { AuthenticatedPagesIdentity } from "./auth.ts";
import { HttpError, json, logFailure, maySharePages, sharingRefusalCode } from "./auth.ts";
import type { CountedPrefix, countedStorage } from "./catalog-counts.ts";
import type { OwnedIndexItem, PageIndexMark } from "./catalog-index.ts";
import { markPagesForIndex } from "./catalog-index.ts";
import { locationEntries, projectOf, restoreTarget } from "./catalog-location.ts";
import type { CatalogObject } from "./catalog-spaces.ts";
import { catalogObject } from "./catalog-spaces.ts";
import type { CatalogEntry, LifecycleSnapshot } from "./catalog.ts";
import {
  intentState,
  knownRevision,
  lifecycleIndexItem,
  lifecycleSlot,
  lifecycleSlotKey,
  listAll,
  observedLifecycleRevision,
  projectLifecycle,
  releaseLifecycleSlot,
  runSlot,
} from "./catalog.ts";
import { forwarded } from "./gateway-forward.ts";
import { lifecycleRoutes } from "./gateway.ts";
import type { CatalogHostEnv } from "./host-env.ts";
import {
  hasChildren,
  leafRefusalOf,
  lifecycleBounds,
  lifecycleUnsettled,
  slotPrefix,
} from "./host-support.ts";
import type {
  IntentRefusal,
  LeafEvent,
  LifecycleOperation as CatalogLifecycleOperation,
  NewRequestEvent,
  OperationIntentEffect,
  OperationIntentEvent,
  OperationIntentState,
  PageReplyEvent,
  PendingIntentState,
  ResumeRequestEvent,
} from "./operation-intent.ts";
import { holdsSlot, operationIntent, replies } from "./operation-intent.ts";
import type { OperationEntry, inspectOperation } from "./operation-journal.ts";
import { reserveOperation } from "./operation-journal.ts";
import { quotaRefusal } from "./page-quota.ts";
import { callerLifecycleArguments } from "./page-request.ts";
import { inheritedAudience, type ProjectAccessEnv } from "./project-access.ts";

export interface CatalogLifecycleHost {
  env: CatalogHostEnv;
  readonly storage: ReturnType<typeof countedStorage<DurableObjectStorage>>;
  capacity(
    prefix: CountedPrefix,
    limit: number,
    slotKey?: string,
  ): Promise<{ room: boolean; count: number }>;
  pageLifecycle(pageId: string, ms?: number): Promise<LifecycleSnapshot>;
  notifyTombstone(pageId: string): Promise<void>;
  indexInBackground(principal: string, items: OwnedIndexItem[], marks: PageIndexMark[]): void;
  checkLeaf(pageId: string): Promise<LeafEvent>;
}

type Inspection = Awaited<ReturnType<typeof inspectOperation>>;

type LifecycleRun = {
  request: Request;
  operation: CatalogLifecycleOperation;
  args: CatalogObject;
  pageId: string;
  key: string;
  digest: string;
  limit: number;
  principal: string;
  row?: OperationEntry;
  reply?: Response;
  capacity?: { room: boolean; count: number; limit: number };
};

/** Room at a lifecycle request's destination: `{ room, count, limit }`.
 * Restore applies the account's Page limit, and Trash the same limit, except
 * that a paused account (limit 0) can always move Pages to Trash. Its Trash
 * then holds at most the Pages it already had, since it can't create more. */
async function destinationCapacity(
  host: CatalogLifecycleHost,
  run: LifecycleRun,
  slotKey?: string,
) {
  if (run.operation === "purge_page") throw new Error("Purge does not reserve capacity");
  const limit = run.limit;
  const exempt = run.operation === "delete_page" && limit === 0;
  const capacity = await host.capacity(
    slotPrefix[run.operation] as CountedPrefix,
    exempt ? Infinity : limit,
    slotKey,
  );
  return { ...capacity, limit };
}

/**
 * Run one delete_page, restore_page or purge_page confirmation through the
 * operation-intent machine. The machine decides each transition. This
 * function reads the facts it needs, runs its effects against storage and the
 * Page in order, and feeds the Page's answers back in until it replies.
 * Requests reach it one at a time through this Catalog's queue.
 */
export async function runLifecycle(
  host: CatalogLifecycleHost,
  request: Request,
  operation: CatalogLifecycleOperation,
  args: CatalogObject & { page_id: string },
  {
    key,
    digest,
    inspected,
    limit,
    identity,
  }: {
    key: string;
    digest: string;
    inspected: Inspection;
    limit: number;
    identity: AuthenticatedPagesIdentity;
  },
) {
  const storage = host.storage;
  const pageId = args.page_id;
  const run: LifecycleRun = {
    request,
    operation,
    args,
    pageId,
    key,
    digest,
    limit,
    principal: identity.principal,
  };
  run.row = inspected.entry;
  let state = await intentState(storage, key, operation, pageId);
  let outcome;
  // A permanent deletion this account observed is terminal, even when a
  // build without Trash wrote the tombstone. A completed request replays
  // first; any other checks here, so a Page never has to ask its owner's
  // Catalog.
  if (
    !["completed", "superseded"].includes(state.name) &&
    (await storage.get(`host/deleted/${pageId}`))
  ) {
    outcome = await stepIntent(host, run, state, { type: "tombstone" });
    if (outcome.reply) return outcome.reply;
    state = outcome.state;
  }
  if (
    operation === "restore_page" &&
    !maySharePages(identity) &&
    ["absent", "reserved", "forwarded"].includes(state.name)
  ) {
    await requirePrivateRestore(host, pageId, identity);
    // Settling this Page's reservation can have moved the intent on.
    state = await intentState(storage, key, operation, pageId);
  }
  if (state.name === "absent") {
    outcome = await stepIntent(host, run, state, await newIntentFacts(host, run));
    if (outcome.reply) return outcome.reply;
    state = outcome.state;
  }
  let event: OperationIntentEvent = { type: "request" };
  if (state.name === "reserved" || state.name === "forwarded")
    ({ event, state } = await pendingIntentFacts(host, run, state));
  for (;;) {
    outcome = await stepIntent(host, run, state, event);
    if (outcome.reply) return outcome.reply;
    if (!outcome.next) throw new Error("An operation intent stopped without a reply");
    ({ state, next: event } = outcome);
  }
}

/** Step the machine and run its effects. `next` is the event the last
 * effect produced (the Page's reply to a forward); `reply` is the HTTP
 * response when the machine answered. */
async function stepIntent(
  host: CatalogLifecycleHost,
  run: LifecycleRun,
  state: OperationIntentState,
  event: OperationIntentEvent,
) {
  const result = operationIntent.step(state, event);
  if (result.rejected !== undefined && result.response === undefined)
    throw new Error(`An operation intent refused ${event.type}: ${result.rejected}`);
  let next;
  for (const effect of result.effects) next = await runIntentEffect(host, run, effect);
  const { response } = result;
  return {
    state: result.state,
    next,
    reply:
      response === undefined
        ? undefined
        : "source" in response && response.source === "page"
          ? run.reply
          : "body" in response
            ? intentReply(run, response)
            : undefined,
  };
}

/** A reply the machine gave. A full destination's reply names its code
 * only; the message, limit and count come from the capacity check. */
function intentReply(run: LifecycleRun, response: IntentRefusal) {
  if (
    response.body?.code === replies.trashFull.body.code ||
    response.body?.code === replies.pageQuota.body.code
  ) {
    if (run.operation === "purge_page" || !run.capacity)
      throw new Error("Missing lifecycle capacity");
    const prefix = slotPrefix[run.operation];
    // Every path to a full reply runs a capacity check first.
    const { status, body } = quotaRefusal(prefix, run.capacity);
    return json(body, status);
  }
  return json(response.body, response.status);
}

async function runIntentEffect(
  host: CatalogLifecycleHost,
  run: LifecycleRun,
  effect: OperationIntentEffect,
): Promise<OperationIntentEvent | undefined> {
  const storage = host.storage;
  const { operation, pageId, key } = run;
  switch (effect.type) {
    case "persist":
      if (effect.state === "reserved") {
        run.row = await reserveOperation(storage, {
          key,
          entry: {
            fingerprint: run.digest,
            pending: true,
            pageId,
            createdAt: new Date().toISOString(),
            // The Page applies a lifecycle request only at this revision.
            expectedRevision: effect.expectedRevision,
          },
        });
        // The capacity check holds while the slot stays reserved. The
        // intent and its slot commit in one write.
        if (effect.slot)
          await storage.put({
            [key]: run.row,
            ...lifecycleSlot(
              operation,
              pageId,
              key,
              undefined,
              await slotPlacement(host, operation, pageId),
            ),
          });
        else await storage.put(key, run.row);
        return;
      }
      // Once forwarded, the Page may apply the request, so its slot can no
      // longer simply expire. The output gate holds the Page request until
      // this write is durable.
      if (!run.row) throw new Error("Missing lifecycle intent row");
      if (effect.state === "forwarded") run.row.forwarded = true;
      if (effect.expectedRevision !== undefined) run.row.expectedRevision = effect.expectedRevision;
      if (effect.receipt) {
        run.row.receipt = effect.receipt;
        run.row.pending = false;
      }
      await storage.put(key, run.row);
      return;
    case "reserve_slot":
      await storage.put(
        lifecycleSlot(
          operation,
          pageId,
          key,
          undefined,
          await slotPlacement(host, operation, pageId),
        ),
      );
      return;
    case "release_slot":
      await releaseLifecycleSlot(storage, operation, pageId, key);
      return;
    case "delete_intent":
      await storage.delete(key);
      return;
    case "sync":
      await storage.sync();
      return;
    case "project": {
      // A replayed receipt may be older than the Page's current state.
      // The mark lands before the projection, so it survives a projection
      // that fails: the next listing settles the Page from whatever entry
      // it has. The owner's row is written after the response.
      const now = new Date().toISOString();
      const item = await lifecycleIndexItem(storage, pageId, effect.current, now);
      const marks = item ? await markPagesForIndex(host.env, storage, [pageId]) : [];
      await projectLifecycle(storage, pageId, effect.current, { marked: true, now });
      if (item && run.principal) host.indexInBackground(run.principal, [item], marks);
      return;
    }
    case "forget_trash":
      await storage.delete(`trash/${pageId}`);
      return;
    case "notify_tombstone":
      await host.notifyTombstone(pageId);
      return;
    case "forward":
      return forwardIntent(host, run, effect);
    case "check_leaf":
      return host.checkLeaf(pageId);
  }
  throw new Error(`An operation intent can't run ${effect.type}`);
}

/** The leaf guard as a `leaf` event. It runs requireLeafPage whatever the
 * Page's revision, settling children's unsettled reservations first. */
export async function checkLeaf(host: CatalogLifecycleHost, pageId: string): Promise<LeafEvent> {
  try {
    await requireLeafPage(host, pageId);
    return { type: "leaf" };
  } catch (error) {
    if (catalogObject(error) && error.code === replies.unsettled.body.code)
      return { type: "leaf", unavailable: true };
    const refusal = leafRefusalOf(error);
    if (!refusal) throw error;
    return { type: "leaf", refusal };
  }
}

/** Forward the request to its Page and return the Page's answer as a
 * `page_reply`. An unread failure is kept to pass through unchanged. */
async function forwardIntent(
  host: CatalogLifecycleHost,
  run: LifecycleRun,
  effect: Extract<OperationIntentEffect, { type: "forward" }>,
): Promise<PageReplyEvent> {
  const { request, operation, args, pageId } = run;
  if (operation === "restore_page") await settleRestoreParent(host, pageId);
  let response;
  try {
    response = await host.env.PAGES.getByName(pageId).fetch(
      forwarded(request, lifecycleRoutes[operation], {
        ...callerLifecycleArguments(args),
        page_id: pageId,
        ...(effect.expectedRevision !== undefined && {
          expected_revision: effect.expectedRevision,
        }),
        ...(effect.replayOnly && { replay_only: true }),
      }),
    );
  } catch (error) {
    logFailure(error, "catalog");
    return { type: "page_reply", unavailable: true };
  }
  run.reply = response;
  if (!response.ok) {
    const rejected = response.headers.get("x-pages-lifecycle-rejected");
    return {
      type: "page_reply",
      status: response.status,
      ...(rejected === "before-change" && { rejected }),
    };
  }
  const { receipt, current } = await response.json();
  // A restore's receipt reports where this Catalog's projection, the next
  // effect, puts the Page.
  if (operation === "restore_page" && receipt?.restored === true && current?.state === "active") {
    const { location } = await restoreTarget(host.storage, pageId);
    const spaceId =
      typeof location.parent_id === "string"
        ? projectOf(await locationEntries(host.storage), location.parent_id)
        : (location.space_id ?? null);
    if (spaceId || location.parent_id)
      Object.assign(receipt, { space_id: spaceId, parent_id: location.parent_id });
  }
  const known = await knownRevision(host.storage, pageId);
  return {
    type: "page_reply",
    status: response.status,
    receipt,
    current,
    ...(known !== undefined && { known }),
  };
}

/** Refuse a restore that would share the Page, for a credential that may not
 * share. A Page shared through its parents or Project can gain readers while
 * it is in Trash, and nothing records when a grant was made, so any shared
 * destination refuses. The Page stays in Trash. A restore the Page already
 * applied is settled first and passes: it has no Trash entry left. */
async function requirePrivateRestore(
  host: CatalogLifecycleHost,
  pageId: string,
  identity: AuthenticatedPagesIdentity,
) {
  const storage = host.storage;
  await settleReservation(host, pageId);
  const trashed = await storage.get<CatalogEntry>(`trash/${pageId}`);
  if (!trashed || trashed.reservation || trashed.project_content) return;
  await settleRestoreParent(host, pageId);
  const { location } = await restoreTarget(storage, pageId);
  const entries = await locationEntries(storage);
  const parentId = typeof location.parent_id === "string" ? location.parent_id : null;
  const parent = parentId ? deriveLocation(entries, parentId) : null;
  const audience = await inheritedAudience(host.env as ProjectAccessEnv, identity.principal, {
    spaceId: parentId
      ? projectOf(entries, parentId)
      : typeof location.space_id === "string"
        ? location.space_id
        : null,
    ancestors: parentId ? [parentId, ...(parent?.ok ? parent.ancestors : [])] : [],
  });
  if (audience === "unavailable")
    throw new HttpError(
      503,
      "The sharing of this Page's parent or Project is temporarily unavailable",
      "project_policy_unavailable",
    );
  if (audience !== "private")
    throw new HttpError(
      403,
      `Pages sharing permission is required to restore a Page ${audience === "project" ? "into a shared Project" : "under a shared parent"}. Its owner can restore it in the browser`,
      sharingRefusalCode(identity),
    );
}

/** What a new lifecycle request needs before it is reserved: the leaf
 * guard for Trash, room at its destination, and the lifecycle revision
 * this account last observed for the Page. */
async function newIntentFacts(
  host: CatalogLifecycleHost,
  run: LifecycleRun,
): Promise<NewRequestEvent> {
  const { operation, pageId } = run;
  const storage = host.storage;
  if (operation === "delete_page") await requireLeafPage(host, pageId);
  const slotKey = lifecycleSlotKey(operation, pageId);
  let destination: NewRequestEvent["destination"] = "none";
  if (slotKey) {
    // The check counts this Page's own slot first, removing it when stale.
    run.capacity = await destinationCapacity(host, run, slotKey);
    const entry = await storage.get<CatalogEntry>(slotKey);
    destination = !entry
      ? run.capacity.room
        ? "room"
        : "full"
      : entry.reservation
        ? "taken"
        : "entry";
  }
  const revision = await observedLifecycleRevision(storage, pageId);
  return { type: "request", operation, pageId, destination, revision };
}

/** What a pending request needs before it continues. Capacity, and for
 * Trash the leaf guard, are read only when it no longer holds its slot. */
async function pendingIntentFacts(
  host: CatalogLifecycleHost,
  run: LifecycleRun,
  state: PendingIntentState,
) {
  const storage = host.storage;
  const { operation, pageId, key } = run;
  const entry =
    state.slot === "live" && operation !== "purge_page"
      ? await storage.get<CatalogEntry>(slotPrefix[operation] + pageId)
      : null;
  const event: ResumeRequestEvent = {
    type: "request",
    expired: entry ? !((entry.expires_at ?? 0) > Date.now()) : false,
  };
  if (holdsSlot(state, event.expired)) return { event, state };
  const slotKey = lifecycleSlotKey(operation, pageId);
  run.capacity = await destinationCapacity(host, run, slotKey);
  event.capacity = run.capacity.room;
  // Counting may have removed this intent's own expired slot.
  const refreshed = await intentState(storage, key, operation, pageId);
  if (refreshed.name !== "forwarded" && refreshed.name !== "reserved")
    throw new Error("Missing reserved lifecycle state");
  state = { ...state, slot: refreshed.slot };
  // A trash that lost its slot never applied (an applied one leaves a real
  // Trash entry), so it runs the leaf guard again before it may apply: a
  // child can have arrived since.
  if (event.capacity && operation === "delete_page") {
    const refusal = await leafRefusal(host, pageId, state);
    event.leaf = refusal ? "refused" : "ok";
    if (refusal) event.refusal = refusal;
  }
  return { event, state };
}

/** The leaf guard for a resumed trash that lost its slot. If the Page's
 * lifecycle is still at the intent's revision, forwarding would apply the
 * request, so a new child refuses it here. If the lifecycle moved,
 * forwarding replays a recorded receipt or comes back superseded, and the
 * machine runs the guard again before any retarget. */
async function leafRefusal(host: CatalogLifecycleHost, pageId: string, state: PendingIntentState) {
  const current = await boundedLifecycle(host, pageId, Date.now() + lifecycleBounds.passMs);
  if (current.state !== "active" || (current.revision ?? 0) !== state.expectedRevision) return;
  try {
    await requireLeafPage(host, pageId);
    return undefined;
  } catch (error) {
    const refusal = leafRefusalOf(error);
    if (!refusal) throw error;
    return refusal;
  }
}

/** Trash moves one Page at a time in this build. A Page with active
 * children, or children still being created, stays put until they move,
 * so no Page is ever active under a trashed parent. A Project's content
 * document stays with its Project. Both checks run before anything is
 * reserved.
 *
 * A child with an unsettled Trash or restore reservation is settled against
 * its Page first: a lost response can hide a transition that already
 * applied. A restore reservation counts through the parent it records. One
 * still unapplied afterwards is not a child: once this Page is in Trash,
 * that restore returns to the top level. */
export async function requireLeafPage(host: CatalogLifecycleHost, pageId: string) {
  const storage = host.storage;
  const entry = await storage.get<CatalogEntry>(`page/${pageId}`);
  if (!entry) return;
  if (entry.project_content)
    throw new HttpError(
      409,
      "This is a Project's content. It belongs to its Project and can't move to Trash",
      "project_content_protected",
    );
  const unsettled = [];
  for (const child of (await listAll<CatalogEntry>(storage, "page/")).values()) {
    if (!child?.page_id || child.page_id === pageId) continue;
    const trashed = await storage.get<CatalogEntry>(`trash/${child.page_id}`);
    const parent =
      child.parent_id ?? (child.reservation && trashed ? (trashed.parent_id ?? null) : null);
    if (parent !== pageId) continue;
    if (child.reservation || trashed?.reservation) unsettled.push(child.page_id);
    else throw hasChildren();
  }
  await settleReservations(host, unsettled);
  for (const childId of unsettled) {
    const child = await storage.get<CatalogEntry>(`page/${childId}`);
    if (child && !child.reservation) throw hasChildren();
  }
}

/** Settle several Pages' reservations within one budget: at most
 * `lifecycleBounds.concurrency` reads at a time, each bounded, and no read
 * starts after the pass deadline. An exhausted budget refuses the request
 * as retryable instead of holding the Catalog queue. */
export async function settleReservations(
  host: CatalogLifecycleHost,
  pageIds: string[],
  deadline = Date.now() + lifecycleBounds.passMs,
) {
  const queue = [...pageIds];
  const failures: unknown[] = [];
  const worker = async () => {
    while (queue.length && !failures.length) {
      try {
        const pageId = queue.shift();
        if (pageId === undefined) break;
        await settleReservation(host, pageId, deadline);
      } catch (error) {
        failures.push(error);
      }
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(lifecycleBounds.concurrency, queue.length) }, worker),
  );
  if (failures.length) throw failures[0];
}

/** Reconcile a Page's pending Trash or restore reservation with the Page,
 * the authority for its lifecycle. A transition the Page already applied is
 * projected into this account's entries; an unapplied one keeps its
 * reservation, since its intent may still apply on retry. A reservation
 * whose intent is no longer pending is stale and removed. When the Page
 * can't answer, the caller is refused rather than left to guess. Each
 * reservation is a `settle` event for its operation intent. */
export async function settleReservation(
  host: CatalogLifecycleHost,
  pageId: string,
  deadline = Date.now() + lifecycleBounds.passMs,
) {
  const storage = host.storage;
  for (const key of [`page/${pageId}`, `trash/${pageId}`]) {
    const entry = await storage.get<CatalogEntry>(key);
    if (!entry?.reservation) continue;
    const { response } = await runSlot(storage, key, entry, { type: "settle" }, (id) =>
      boundedLifecycle(host, id, deadline),
    );
    if (response && "body" in response)
      throw new HttpError(response.status, String(response.body.error), String(response.body.code));
  }
}

/** A Page's lifecycle read within `deadline`, or a retryable refusal. */
async function boundedLifecycle(host: CatalogLifecycleHost, pageId: string, deadline: number) {
  const left = deadline - Date.now();
  if (left <= 0) throw lifecycleUnsettled();
  try {
    return await host.pageLifecycle(pageId, Math.min(lifecycleBounds.readMs, left));
  } catch (error) {
    logFailure(error, "lifecycle-state");
    throw lifecycleUnsettled();
  }
}

/** Where a pending restore returns its Page: the parent (or a root's
 * Project) its Trash entry records. */
async function slotPlacement(host: CatalogLifecycleHost, operation: string, pageId: string) {
  if (operation !== "restore_page") return undefined;
  const entry = await host.storage.get<CatalogEntry>(`trash/${pageId}`);
  return entry && !entry.reservation
    ? { space_id: entry.space_id ?? null, parent_id: entry.parent_id ?? null }
    : undefined;
}

/** Settle the restoring Page's parent's Trash reservation, so a trash that
 * already applied is projected before this restore's projection decides
 * whether the parent can still hold it. */
async function settleRestoreParent(host: CatalogLifecycleHost, pageId: string) {
  const storage = host.storage;
  const parentId = (await storage.get<CatalogEntry>(`trash/${pageId}`))?.parent_id;
  if (parentId && (await storage.get<CatalogEntry>(`trash/${parentId}`))?.reservation)
    await settleReservation(host, parentId);
}
