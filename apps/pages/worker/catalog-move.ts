import type { DurableObjectState, DurableObjectStorage } from "@cloudflare/workers-types";
import type { PlannedMoveWrite } from "../model/location.ts";
import { deriveLocation, planMove, subtreeOf } from "../model/location.ts";
import type { AuthenticatedPagesIdentity } from "./auth.ts";
import { json, logFailure } from "./auth.ts";
import type { countedStorage } from "./catalog-counts.ts";
import {
  locationScan,
  movedTrashEntries,
  parentActive,
  projectOf,
  rekeyedEntries,
} from "./catalog-location.ts";
import type { CatalogObject, CatalogSpaceEntry } from "./catalog-spaces.ts";
import { catalogObject } from "./catalog-spaces.ts";
import type { CatalogEntry } from "./catalog.ts";
import { listAll } from "./catalog.ts";
import type { CatalogHostEnv } from "./host-env.ts";
import { notifyPagesAccessChanged } from "./host-support.ts";
import type {
  MoveCode,
  MoveInspectedEvent,
  MovePageEffect,
  MovePageEvent,
  MovePageState,
  MovePlannedEvent,
  MoveReceipt,
} from "./move-page.ts";
import { LOCATION_REVISION_KEY, movePage as movePageMachine } from "./move-page.ts";
import { fingerprint, operationKey } from "./mutations.ts";
import { replies } from "./operation-intent.ts";
import type { OperationEntry } from "./operation-journal.ts";
import { inspectOperation, reserveOperation } from "./operation-journal.ts";
import { validateMoveInput } from "./page-request.ts";
import {
  aclHasSharedAccess,
  readAncestorPolicy,
  readProjectPolicy,
  type NamedDurableObjectNamespace,
} from "./project-access.ts";
import { STORAGE_KEYS_PER_CALL } from "./storage-guard.ts";

export interface CatalogMoveHost {
  ctx: DurableObjectState;
  env: CatalogHostEnv;
  readonly storage: ReturnType<typeof countedStorage<DurableObjectStorage>>;
  locationShape(): Promise<unknown>;
  settleReservations(pageIds: string[], deadline?: number): Promise<void>;
  runMoveEffect(run: MoveRun, effect: MovePageEffect): Promise<MovePageEvent | undefined>;
}

export type MoveRun = ReturnType<typeof validateMoveInput> & {
  identity: AuthenticatedPagesIdentity;
  key: string;
  digest: string;
  plan?: PlannedMoveWrite;
  receipt?: MoveReceipt;
  sourceSpace?: string | null;
  sourceParent?: string | null;
  movedActiveIds?: string[];
  trashedDescendants?: string[];
};

/**
 * Run one move_page through the move-page machine (move-page.ts). This
 * function validates the input, runs the shape pass, then feeds the machine
 * what it reads: the journal row, the settled reservations, the plan and
 * the barrier. The machine decides every step; the plan it approves is kept
 * here for the one put. Requests reach this one at a time through the
 * Catalog's queue.
 */
export async function movePage(
  host: CatalogMoveHost,
  identity: AuthenticatedPagesIdentity,
  args: CatalogObject,
) {
  const { pageId, parentId, spaceId, position } = validateMoveInput(args);
  // Input is sound: the shape pass runs first, as for every queued write.
  await host.locationShape();
  const run: MoveRun = {
    identity,
    pageId,
    parentId,
    spaceId,
    position,
    key: await operationKey(args, identity, "catalog"),
    digest: await fingerprint("move_page", args, identity),
  };
  let state: MovePageState = { name: "received" };
  let event: MovePageEvent = await inspectMove(host, run);
  for (;;) {
    const result = movePageMachine.step(state, event);
    if (result.rejected !== undefined)
      throw new Error(`move_page refused ${event.type}: ${result.rejected}`);
    let next;
    for (const effect of result.effects) next = await host.runMoveEffect(run, effect);
    if (result.response !== undefined) return json(result.response.body, result.response.status);
    if (!next) throw new Error("move_page stopped without a reply");
    ({ state } = result);
    event = next;
  }
}

/** The journal's answer for this key as an `inspected` event. */
async function inspectMove(host: CatalogMoveHost, run: MoveRun): Promise<MoveInspectedEvent> {
  let inspected;
  try {
    inspected = await inspectOperation(host.storage, { key: run.key, digest: run.digest });
  } catch (error) {
    if (catalogObject(error) && error.code === "nonce_conflict")
      return { type: "inspected", row: "conflict" };
    throw error;
  }
  const row = inspected.entry;
  if (!row) return { type: "inspected", row: "absent" };
  if (row.pending) return { type: "inspected", row: "pending" };
  const receipt = row.receipt;
  if (
    !catalogObject(receipt) ||
    typeof receipt.page_id !== "string" ||
    (receipt.parent_id !== null && typeof receipt.parent_id !== "string") ||
    typeof receipt.position !== "string" ||
    typeof receipt.location_revision !== "number"
  )
    throw new Error("Invalid completed move receipt");
  return {
    type: "inspected",
    row: "completed",
    receipt: {
      ...receipt,
      page_id: receipt.page_id,
      parent_id: receipt.parent_id,
      position: receipt.position,
      location_revision: receipt.location_revision,
    },
  };
}

export async function runMoveEffect(
  host: CatalogMoveHost,
  run: MoveRun,
  effect: MovePageEffect,
): Promise<MovePageEvent | undefined> {
  const storage = host.storage;
  switch (effect.type) {
    case "settle":
      try {
        await host.settleReservations([
          ...new Set([run.pageId, run.parentId].filter((id) => id !== null)),
        ]);
        return { type: "settled", ok: true };
      } catch (error) {
        if (catalogObject(error) && error.code === replies.unsettled.body.code)
          return { type: "settled", ok: false };
        throw error;
      }
    case "plan":
      return planMoveEvent(host, run);
    case "write":
      await writeMove(host, run);
      return undefined;
    case "sync":
      try {
        await storage.sync();
        return { type: "synced", ok: true };
      } catch (error) {
        logFailure(error, "catalog-move");
        return { type: "synced", ok: false };
      }
  }
  throw new Error(`move_page can't run ${effect.type}`);
}

/**
 * Plan the move as a `planned` event. The model's `planMove` decides over
 * this Catalog's location entries; what it can't see is checked here first:
 * a Page this account only has shared (`not_page_owner`), one still being
 * created (`page_not_found`, as listings hide it), a parent leaving for
 * Trash (its reservation, which the entries skip), and a named Project
 * this account doesn't own (`project_not_found`). A Page can move between
 * containers: from Your items into a Project, out of one to Your items, or
 * from one Project to another. Trashed descendants move with the subtree
 * and are reported apart from the active ones.
 */
async function planMoveEvent(host: CatalogMoveHost, run: MoveRun): Promise<MovePlannedEvent> {
  const storage = host.storage;
  const { pageId, parentId, spaceId, position } = run;
  const refuse = (code: MoveCode, message: string): MovePlannedEvent => ({
    type: "planned",
    ok: false,
    code,
    message,
  });
  const { entries, contents } = await locationScan(storage);
  if (contents.has(pageId))
    return refuse(
      "project_content_protected",
      "This is a Project's content. It belongs to its Project and can't be moved",
    );
  const entry = entries.get(pageId);
  if (!entry) {
    if (await storage.get<CatalogEntry>(`shared/${pageId}`))
      return refuse(
        "not_page_owner",
        "Only the Page's owner can move it; this Page is shared with you",
      );
    return refuse("page_not_found", "Page not found");
  }
  if (entry.state === "pending") return refuse("page_not_found", "Page not found");
  if (parentId && !(await parentActive(storage, parentId)))
    return refuse("parent_unavailable", "The parent Page is missing, pending or in Trash");
  // Placement supplies inherited Project access; direct Page grants stay on
  // the Page. Both source and destination belong to this owner's Catalog,
  // and cross-container moves notify moved Pages to refresh their lease.
  const derivedParent = parentId ? deriveLocation(entries, parentId) : null;
  const destinationSpace =
    typeof spaceId === "string" ? spaceId : derivedParent?.ok ? derivedParent.space_id : null;
  if (typeof destinationSpace === "string") {
    const record = await storage.get<CatalogSpaceEntry>(`space/${destinationSpace}`);
    if (!record || record.pending || record.deletion)
      return refuse("project_not_found", "Project not found");
  }
  const sourceLocation = deriveLocation(entries, pageId);
  const sourceSpace = projectOf(entries, pageId);
  const sourceParent = entry.parent_id ?? null;
  const sourceAncestors = new Set(sourceLocation.ok ? sourceLocation.ancestors : []);
  const destination = {
    ...(spaceId !== undefined && { project_id: spaceId }),
    ...(parentId && { parent_id: parentId }),
  };
  const revision = (await storage.get<number>(LOCATION_REVISION_KEY)) ?? 0;
  const projects = [...(await listAll<CatalogSpaceEntry>(storage, "space/")).values()]
    .filter((record) => record?.space_id && !record.pending && !record.deletion)
    .map((record) => record.space_id);
  const plan = planMove({ revision, entries, contents, projects }, pageId, destination, position);
  if (!plan.ok) return refuse(plan.code, plan.message);
  // An OAuth credential without `pages:share` may organize private Pages,
  // but cannot move a Page into a shared Project or under a shared ancestor.
  if (run.identity.credentialKind === "oauth" && !run.identity.canShare) {
    const enteredSpace =
      plan.moved.space_id && plan.moved.space_id !== sourceSpace ? plan.moved.space_id : null;
    const destAncestors = plan.moved.parent_id
      ? [plan.moved.parent_id, ...(derivedParent?.ok ? derivedParent.ancestors : [])]
      : [];
    const addedAncestors = destAncestors.filter((id) => !sourceAncestors.has(id));
    if (enteredSpace || addedAncestors.length > 0) {
      const owner = run.identity.principal;
      const projectsNs = host.env.PROJECTS as NamedDurableObjectNamespace | undefined;
      const pagesNs = host.env.PAGES as NamedDurableObjectNamespace | undefined;
      const unavailable = () =>
        refuse("move_policy_unavailable", "Destination sharing policy is temporarily unavailable");
      if ((enteredSpace && !projectsNs) || (addedAncestors.length > 0 && !pagesNs))
        return unavailable();
      try {
        const [spacePolicy, ancestorPolicies] = await Promise.all([
          enteredSpace && projectsNs
            ? readProjectPolicy(projectsNs, owner, enteredSpace)
            : Promise.resolve(null),
          addedAncestors.length > 0 && pagesNs
            ? Promise.all(addedAncestors.map((id) => readAncestorPolicy(pagesNs, owner, id)))
            : Promise.resolve([]),
        ]);
        if (
          spacePolicy &&
          aclHasSharedAccess({
            members: spacePolicy.members,
            invites: spacePolicy.invites,
            organizationAccess: spacePolicy.organizationAccess,
          })
        )
          return refuse(
            "oauth_insufficient_scope",
            "Pages sharing permission is required to move a Page into a shared Project",
          );
        if (
          ancestorPolicies.some(
            (policy) =>
              policy &&
              aclHasSharedAccess({
                members: policy.members,
                invites: policy.invites,
                domainView: policy.domainView,
                organizationAccess: policy.organizationAccess,
              }),
          )
        )
          return refuse(
            "oauth_insufficient_scope",
            "Pages sharing permission is required to move a Page under a shared parent",
          );
        // This Catalog holds an entry for each of them, so a host that answers
        // "not found" leaves its sharing unknown, not absent.
        if ((enteredSpace && !spacePolicy) || ancestorPolicies.includes(null)) return unavailable();
      } catch {
        return unavailable();
      }
    }
  }
  const trashedIds = subtreeOf(entries, pageId)
    .filter(({ page_id }) => entries.get(page_id)?.state === "trashed")
    .map(({ page_id }) => page_id);
  const trashed = trashedIds.length;
  run.sourceSpace = sourceSpace;
  run.sourceParent = sourceParent;
  run.movedActiveIds = subtreeOf(entries, pageId)
    .filter(({ page_id }) => entries.get(page_id)?.state !== "trashed")
    .map(({ page_id }) => page_id);
  run.plan = plan;
  run.trashedDescendants = trashedIds;
  run.receipt = {
    page_id: pageId,
    space_id: plan.moved.space_id,
    parent_id: plan.moved.parent_id,
    position: plan.moved.position,
    location_revision: plan.revision,
    descendants: plan.moved.descendants - trashed,
    trashed_descendants: trashed,
  };
  return { type: "planned", ok: true, receipt: run.receipt };
}

/**
 * The one put: the moved entry with its new parent and position, the
 * destination siblings the plan rekeyed, the location revision, the
 * completed journal row with its receipt. D1 rows carry no location, so
 * a move writes no index mark.
 * `reserveOperation` checks capacity and writes nothing, so the row goes
 * in with the rest. Storage takes at most STORAGE_KEYS_PER_CALL keys per
 * put, so a large rebalance is several puts inside one transaction; a
 * counted put may add the two count keys to a chunk, so chunks leave room.
 * Trashed descendants' `trash/` entries are rewritten in the same
 * transaction and count toward the same per-put limit.
 */
async function writeMove(host: CatalogMoveHost, run: MoveRun) {
  const storage = host.storage;
  const { pageId, key, plan } = run;
  if (!plan || !run.receipt) throw new Error("Missing planned move");
  const row: OperationEntry = await reserveOperation(storage, {
    key,
    entry: {
      fingerprint: run.digest,
      pending: true,
      pageId,
      createdAt: new Date().toISOString(),
    },
  });
  row.pending = false;
  row.receipt = run.receipt;
  const rekeyed: Record<string, string> = {};
  for (const [id, entry] of Object.entries(plan.entries))
    if (id !== pageId) rekeyed[id] = entry.position;
  const transact = (
    work: (target: Pick<DurableObjectStorage, "get" | "put" | "delete" | "list">) => Promise<void>,
  ) => (typeof storage.transaction === "function" ? storage.transaction(work) : work(storage));
  await transact(async (target) => {
    const current = await target.get<CatalogEntry>(`page/${pageId}`);
    if (!current || current.reservation) throw new Error("The moved Page lost its entry");
    const { space_id: _space, ...kept } = current;
    const puts = Object.entries({
      ...(await rekeyedEntries(target, rekeyed)),
      [`page/${pageId}`]: {
        ...kept,
        parent_id: plan.moved.parent_id,
        position: plan.moved.position,
        // Only a root carries its Project.
        ...(plan.moved.parent_id === null &&
          plan.moved.space_id && { space_id: plan.moved.space_id }),
      },
      // Trashed sub-pages record the Project they would restore to if
      // their parent is gone by then; after a move that is the
      // destination's Project, or none for Your items.
      ...(await movedTrashEntries(target, run.trashedDescendants ?? [], plan.moved.space_id)),
      [LOCATION_REVISION_KEY]: plan.revision,
      [key]: row,
    });
    // D1 rows carry no location, so a move leaves the account index as it
    // was. Location filters read these entries.
    const perPut = STORAGE_KEYS_PER_CALL - 2;
    for (let at = 0; at < puts.length; at += perPut)
      await target.put(Object.fromEntries(puts.slice(at, at + perPut)));
  });
  if (
    (run.sourceSpace !== plan.moved.space_id || run.sourceParent !== plan.moved.parent_id) &&
    run.movedActiveIds?.length
  ) {
    const push = notifyPagesAccessChanged(host.env, run.movedActiveIds);
    if (typeof host.ctx.waitUntil === "function") host.ctx.waitUntil(push);
    else void push;
  }
}
