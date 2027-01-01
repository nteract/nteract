import type { DurableObjectState, DurableObjectStorage } from "@cloudflare/workers-types";
import { MAX_DEPTH, deriveLocation } from "../model/location.ts";
import { starterId, starterTitle } from "../shared/starter-pages.ts";
import { starterContent } from "../shared/starter-content.ts";
import { partsAssets } from "../shared/starter-parts.ts";
import type { AuthenticatedPagesIdentity } from "./auth.ts";
import { HttpError, authenticate, errorResponse, json, readJson, requireWrite } from "./auth.ts";
import type { CountedPrefix, countedStorage } from "./catalog-counts.ts";
import type { OwnedIndexItem, PageIndexMark } from "./catalog-index.ts";
import { markPagesForIndex } from "./catalog-index.ts";
import {
  appendPosition,
  locationEntries,
  receiptLocation,
  rekeyedEntries,
} from "./catalog-location.ts";
import type { CatalogObject, CatalogSpaceEntry, Creation } from "./catalog-spaces.ts";
import { catalogFields, catalogObject, hasCreationId } from "./catalog-spaces.ts";
import type { CatalogEntry, LifecycleSnapshot } from "./catalog.ts";
import { catalogTitle, countSlot } from "./catalog.ts";
import { forwarded } from "./gateway-forward.ts";
import type { CatalogHostEnv } from "./host-env.ts";
import { PAGE_LIMIT_KEY } from "./host-support.ts";
import { fingerprint } from "./mutations.ts";
import type { OperationEntry, inspectOperation } from "./operation-journal.ts";
import { reserveOperation } from "./operation-journal.ts";
import { forwardedPageLimit, resolvePageQuota, validPageLimit } from "./page-quota.ts";
import { validateCreateInput } from "./page-request.ts";
import type { ForwardedCreationState } from "./project-create.ts";
import {
  FORWARD_REJECTED_HEADER,
  PROJECT_CREATE_PATH,
  fenceMoved,
  forwardAnswer,
  forwardKey,
  forwardedCreationState,
  forwardedCreationTransition,
  projectOwnerQuotaError,
  requireCreateItems,
  validForwardId,
} from "./project-create.ts";
import { requirePageIdArgument, requireSpaceIdArgument, spaceNotFound } from "./spaces.ts";
import { storeStarterAssets } from "./starter-assets.ts";
import { creationParts, populateStarter, starterStaged } from "./starter-pages.ts";
import { REPLAYED_RECEIPT_HEADER } from "./usage.ts";

export interface CatalogCreationHost {
  ctx: DurableObjectState;
  env: CatalogHostEnv;
  readonly storage: ReturnType<typeof countedStorage<DurableObjectStorage>>;
  locationShape(): Promise<unknown>;
  capacity(
    prefix: CountedPrefix,
    limit: number,
    slotKey?: string,
  ): Promise<{ room: boolean; count: number }>;
  pageLifecycle(pageId: string, ms?: number): Promise<LifecycleSnapshot>;
  indexInBackground(principal: string, items: OwnedIndexItem[], marks: PageIndexMark[]): void;
}

type Inspection = Awaited<ReturnType<typeof inspectOperation>>;

type ForwardBinding = { forward_id: string; owner: string; space_id: string; parent_id?: string };

function forwardBinding(row: OperationEntry | undefined): ForwardBinding {
  const forward = row?.forward;
  if (
    !catalogObject(forward) ||
    typeof forward.forward_id !== "string" ||
    typeof forward.owner !== "string" ||
    typeof forward.space_id !== "string" ||
    (forward.parent_id !== undefined && typeof forward.parent_id !== "string")
  )
    throw new Error("Missing forwarded creation binding");
  return {
    forward_id: forward.forward_id,
    owner: forward.owner,
    space_id: forward.space_id,
    ...(forward.parent_id !== undefined && { parent_id: forward.parent_id }),
  };
}

/** Finish a reserved create_page or register_page: the Page host creates
 * the document, then this Catalog commits the entry and the receipt. A
 * pending entry with a `creator` is a forwarded creation (projectCreate):
 * the Page host learns this Catalog's account as its owner and checks the
 * creator with this Catalog before it accepts. */
export async function completeCreation(
  host: CatalogCreationHost,
  request: Request,
  {
    key,
    intent,
    args,
    registering = false,
    resumed,
    owner,
  }: {
    key: string;
    intent: Creation;
    args: CatalogObject;
    registering?: boolean;
    resumed: boolean;
    owner: string;
  },
) {
  const pageId = intent.pageId;
  const starter = registering ? null : starterId(args.starter);
  const parts = starter ? creationParts(starter, intent) : null;
  // A staged starter has no Catalog entry until its last edit lands.
  const staged = !!parts && starterStaged(parts);
  const pending = staged ? undefined : await host.storage.get<CatalogEntry>(`page/${pageId}`);
  if (!pending && !staged) throw new Error("A pending creation has no Catalog entry");
  if (resumed && pending?.parent_id) await activeParent(host, pending.parent_id);
  const delegated = typeof pending?.creator === "string";
  // The Page learns its content and owner, never its location.
  const response = await host.env.PAGES.getByName(pageId).fetch(
    forwarded(
      request,
      registering ? "/internal/register" : "/internal/create",
      registering
        ? { ...args, page_id: pageId }
        : {
            title: starter ? starterTitle(starter, intent.starterOverride === true) : args.title,
            markdown: starter ? intent.templateBody : args.markdown,
            page_id: pageId,
            ...(delegated && { owner }),
          },
    ),
  );
  if (!response.ok && response.headers.get("x-pages-create-rejected") === "before-intent") {
    // Only this explicit pre-intent rejection proves there is no Page
    // creation to recover. Ambiguous failures retain their reservation.
    await host.storage.delete(`page/${pageId}`);
    await host.storage.delete(key);
    await host.storage.sync();
  }
  if (!response.ok) return response;
  // The receipt reports the location this Catalog recorded.
  const createdReceipt = await response.json();
  if (starter && parts && staged) {
    const names = partsAssets(starterContent[starter], parts);
    const stored = catalogObject(intent.starterAssets) ? intent.starterAssets : {};
    const missing = names.filter((name) => typeof stored[name] !== "string");
    if (missing.length && !host.env.PAGES_ASSETS)
      throw new HttpError(503, "Starter asset storage is unavailable");
    const assets: Record<string, string> = {
      ...Object.fromEntries(
        names.flatMap((name) => (typeof stored[name] === "string" ? [[name, stored[name]]] : [])),
      ),
      ...(missing.length &&
        host.env.PAGES_ASSETS &&
        (await storeStarterAssets(host.env.PAGES_ASSETS, pageId, missing))),
    };
    const result = await populateStarter(request, host.env.PAGES.getByName(pageId), {
      id: starter,
      parts,
      assets,
      pageId,
      revision: createdReceipt.revision,
    });
    if (result instanceof Response) return result;
    createdReceipt.revision = result;
  }
  // The Catalog serializes creates through publication. An interrupted
  // staged starter joins the current root order when it finally succeeds.
  const placement = pending ? undefined : await resolveLocation(host, request, {});
  const recorded: CatalogEntry = pending ?? {
    page_id: pageId,
    ...(typeof intent.createdAt === "string" && {
      created_at: intent.createdAt,
      updated_at: intent.createdAt,
    }),
    ...placement?.location,
  };
  intent.receipt = {
    ...createdReceipt,
    ...(pending && receiptLocation(await locationEntries(host.storage), pageId)),
  };
  intent.pending = false;
  const { pending: _pending, owner_name: _ownerName, ...created } = recorded;
  const entry = { ...created, title: catalogTitle(intent.receipt?.title) };
  // The mark lands before the entry, so no listing reads D1 without the
  // new Page; the owner's row is written after the response.
  const marks = await markPagesForIndex(host.env, host.storage, [pageId]);
  await host.storage.put({
    ...(placement && (await rekeyedEntries(host.storage, placement.rekeyed))),
    [key]: intent,
    [`page/${pageId}`]: entry,
  });
  await host.storage.sync();
  host.indexInBackground(owner, [{ entry, state: "active" }], marks);
  return json(intent.receipt);
}

/** Keep the fallback from the owner's listing for Project editors. The
 * current principal override is resolved independently on each creation. */
export async function rememberPageLimit(host: CatalogCreationHost, limit: unknown) {
  if (!validPageLimit(limit)) return;
  if ((await host.storage.get<{ limit: number }>(PAGE_LIMIT_KEY))?.limit === limit) return;
  await host.storage.put(PAGE_LIMIT_KEY, { limit, at: Date.now() });
}

/** The owner may be offline while an editor adds a Page. Only the email
 * fallback needs the owner's last listing; the principal is known here. */
export async function ownerPageLimit(host: CatalogCreationHost, owner: string) {
  const quota = await resolvePageQuota(host.env, { principal: owner, canWrite: false });
  if (quota.source === "principal") return quota.limit;
  return forwardedPageLimit(
    (await host.storage.get<{ limit: number }>(PAGE_LIMIT_KEY))?.limit,
    host.env,
  );
}

/** Whether create_page's placement names a Project or parent this account
 * doesn't hold: a parent with no entry of its own, or a Project with no
 * `space/` record. Such a placement is a Project member's request. */
export async function placedElsewhere(host: CatalogCreationHost, args: CatalogObject) {
  if (args.parent_id !== undefined && args.parent_id !== null) {
    const parentId = requirePageIdArgument(args.parent_id, "parent_id");
    if (args.space_id !== undefined && args.space_id !== null)
      requireSpaceIdArgument(args.space_id);
    return (
      !(await host.storage.get<CatalogEntry>(`page/${parentId}`)) &&
      !(await host.storage.get<CatalogEntry>(`trash/${parentId}`))
    );
  }
  if (args.space_id === undefined || args.space_id === null) return false;
  return !(await host.storage.get<CatalogSpaceEntry>(
    `space/${requireSpaceIdArgument(args.space_id)}`,
  ));
}

/** The policy snapshot of Project `spaceId` as its owner `owner` holds it:
 * `{ space_id, owner, owner_name, acl }`. Host only, never the caller's
 * credential. */
async function projectPolicy(
  host: CatalogCreationHost,
  spaceId: string | null,
  owner: string | undefined,
) {
  if (spaceId === null) throw spaceNotFound();
  const response = await host.env.PROJECTS.getByName(spaceId).fetch(
    new Request("https://pages.internal/internal/space/policy", {
      method: "POST",
      body: JSON.stringify({ space_id: spaceId, owner }),
    }),
  );
  if (response.status === 404) throw spaceNotFound();
  if (!response.ok) throw new HttpError(503, "Project is temporarily unavailable");
  return response.json();
}

/** Where a member's create_page goes: `{ owner, space_id, parent_id,
 * fence }`. A parent names its owner (the Page host answers to a reader)
 * and its Project (the owner's Catalog derives it). The caller must hold
 * create_items on that Project at ACL revision `fence`. A Project or
 * parent the caller can't open looks missing, as it does today. */
async function projectCreateTarget(
  host: CatalogCreationHost,
  request: Request,
  identity: AuthenticatedPagesIdentity,
  args: CatalogObject,
) {
  const spaceArg =
    args.space_id === undefined || args.space_id === null
      ? null
      : requireSpaceIdArgument(args.space_id);
  const parentId =
    args.parent_id === undefined || args.parent_id === null
      ? null
      : requirePageIdArgument(args.parent_id, "parent_id");
  const parentMissing = () =>
    new HttpError(
      404,
      "Parent Page not found. Sub-pages go under Pages you own, or Pages in a Project where you're an editor.",
      "parent_unavailable",
    );
  let owner;
  let spaceId = spaceArg;
  if (parentId) {
    const page = await host.env.PAGES.getByName(parentId).fetch(
      forwarded(request, "/internal/catalog", {}),
    );
    if (!page.ok) throw parentMissing();
    owner = (await page.json()).owner;
    if (typeof owner !== "string" || owner === identity.principal) throw parentMissing();
    const located = await host.env.CATALOGS.getByName(owner).fetch(
      new Request("https://pages.internal/internal/location", {
        method: "POST",
        body: JSON.stringify({ page_id: parentId }),
      }),
    );
    if (!located.ok) throw parentMissing();
    const location = await located.json();
    if (location.state === "trashed")
      throw new HttpError(
        409,
        "The parent Page is in Trash; restore it before adding Pages under it",
        "parent_unavailable",
      );
    if (location.state !== "active" || location.content || !location.complete)
      throw parentMissing();
    if (!location.space_id) throw parentMissing();
    if (spaceArg && location.space_id !== spaceArg)
      throw new HttpError(
        400,
        "parent_id is not in that Project. Omit project_id: a parent implies its Project.",
        "placement_mismatch",
      );
    spaceId = location.space_id;
  } else {
    if (spaceArg === null) throw spaceNotFound();
    const read = await host.env.PROJECTS.getByName(spaceArg).fetch(
      forwarded(request, "/internal/space/read", { space_id: spaceArg }),
    );
    if (read.status === 404) throw spaceNotFound();
    if (!read.ok) throw new HttpError(503, "Project is temporarily unavailable");
    owner = (await read.json()).owner;
    if (typeof owner !== "string" || owner === identity.principal) throw spaceNotFound();
  }
  const record = await projectPolicy(host, spaceId, owner);
  requireCreateItems(record, identity, parentId ? parentMissing : spaceNotFound);
  return { owner, space_id: spaceId, parent_id: parentId, fence: record.acl?.revision ?? 0 };
}

/**
 * A Project member's create_page from this Catalog, driven by the
 * forwarding-record machine (project-create.ts). The record lives under
 * the caller's nonce and names the owner-side forward_id, so a
 * retry resumes the creation the owner's Catalog reserved. The caller's
 * own Page limit is untouched; the owner's Catalog applies its owner's.
 */
export async function forwardCreate(
  host: CatalogCreationHost,
  request: Request,
  identity: AuthenticatedPagesIdentity,
  args: CatalogObject,
  { key, digest, inspected }: { key: string; digest: string; inspected: Inspection },
) {
  const storage = host.storage;
  let record = inspected.entry;
  let state: ForwardedCreationState = forwardedCreationState(record);
  let event: {
    type: Parameters<typeof forwardedCreationTransition>[1];
    receipt?: CatalogObject | null;
    error?: unknown;
    response?: Response;
  } = { type: "request" };
  let target;
  let fence = null;
  let fences = 0;
  for (;;) {
    const step = forwardedCreationTransition(state, event.type);
    state = step.state;
    switch (step.effect) {
      case "replay": {
        // A previous attempt may have stored its receipt before sync failed.
        await storage.sync();
        if (!record) throw new Error("Missing forwarded creation receipt");
        const replay = json(record.receipt);
        replay.headers.set(REPLAYED_RECEIPT_HEADER, "1");
        return replay;
      }
      case "resolve":
        try {
          target = await projectCreateTarget(host, request, identity, args);
          event = { type: "authorized" };
        } catch (error) {
          event = { type: "denied", error };
        }
        break;
      case "reserve":
        if (!target) throw new Error("Missing forwarded creation target");
        record = await reserveOperation(storage, {
          key,
          entry: {
            fingerprint: digest,
            pending: true,
            forward: {
              forward_id: crypto.randomUUID(),
              owner: target.owner,
              space_id: target.space_id,
              ...(target.parent_id && { parent_id: target.parent_id }),
            },
          },
        });
        await storage.put(key, record);
        fence = target.fence;
        event = { type: "reserved" };
        break;
      case "fence": {
        // The revision this attempt carries. A forward the owner already
        // reserved ignores it; a new one is refused unless it is current.
        const { owner, space_id } = forwardBinding(record);
        fence = await projectPolicy(host, space_id, owner).then(
          (policy) => policy.acl?.revision ?? 0,
          (error) => {
            if (error.code !== "project_not_found") throw error;
            return null;
          },
        );
        event = { type: "fenced" };
        break;
      }
      case "forward": {
        const { forward_id, owner, space_id, parent_id } = forwardBinding(record);
        const response = await host.env.CATALOGS.getByName(owner).fetch(
          forwarded(request, PROJECT_CREATE_PATH, {
            forward_id,
            fence,
            space_id,
            ...(parent_id && { parent_id }),
            title: args.title,
            markdown: args.markdown,
          }),
        );
        const body = await response
          .clone()
          .json()
          .catch(() => null);
        event = { ...forwardAnswer(response, body, ++fences), response };
        break;
      }
      case "complete":
        if (!record || !event.receipt) throw new Error("Missing forwarded creation receipt");
        record = { ...record, pending: false, receipt: event.receipt };
        await storage.put(key, record);
        await storage.sync();
        return json(record.receipt);
      case "release":
        // The owner's Catalog reserved nothing: this key is free again.
        await storage.delete(key);
        await storage.sync();
        if (!event.response) throw new Error("Missing forwarded creation response");
        return event.response;
      case "reply":
        if (event.error) throw event.error;
        if (!event.response) throw new Error("Missing forwarded creation response");
        return event.response;
      default:
        throw new Error(`Unknown forwarded creation effect ${step.effect}`);
    }
  }
}

/**
 * The owner's side of a Project member's create_page (forwardCreate). It
 * runs in this Catalog's queue as the member, whose credential the Page
 * host needs to issue the member's edit authority. The new Page is this
 * account's: it takes a slot of this account's Page limit and its entry
 * records the member as `creator`.
 *
 * A new forward is checked here before anything is reserved: the ACL
 * revision fence the member decided at, create_items for the member,
 * this account's limit, and the placement. Each refusal says it reserved
 * nothing (FORWARD_REJECTED_HEADER). A reserved forward resumes or
 * replays without deciding again: reservation was the authorized moment,
 * so a creation completes once even if the member's role changes after.
 */
export async function projectCreate(host: CatalogCreationHost, request: Request) {
  const storage = host.storage;
  const owner = host.ctx.id.name;
  let reserved = false;
  try {
    const identity = await authenticate(request, host.env);
    requireWrite(identity);
    if (!owner || identity.principal === owner)
      throw new HttpError(400, "A forwarded creation comes from a Project member");
    const body = catalogFields(await readJson(request));
    if (!validForwardId(body?.forward_id)) throw new HttpError(400, "Invalid forward_id");
    requireSpaceIdArgument(body.space_id);
    const parentId =
      body.parent_id === undefined ? null : requirePageIdArgument(body.parent_id, "parent_id");
    if (body.fence !== null && !Number.isSafeInteger(body.fence))
      throw new HttpError(400, "Invalid fence");
    validateCreateInput(body);
    await host.locationShape();
    const key = forwardKey(body.forward_id);
    const digest = await fingerprint(
      "create_page_forwarded",
      {
        forward_id: body.forward_id,
        space_id: body.space_id,
        parent_id: parentId,
        title: body.title,
        markdown: body.markdown,
      },
      identity,
    );
    let intent = await storage.get<Creation>(key);
    if (intent && intent.fingerprint !== digest)
      throw new HttpError(409, "This nonce was used for a different request", "nonce_conflict");
    reserved = !!intent;
    if (intent && !intent.pending) {
      await storage.sync();
      return json(intent.receipt);
    }
    if (!intent) {
      const policy = await forwardedPolicy(host, identity, body, parentId);
      const limit = await ownerPageLimit(host, owner);
      const { room } = await host.capacity("page/", limit);
      if (!room) throw projectOwnerQuotaError(limit);
      const { location, rekeyed } = await resolveLocation(
        host,
        request,
        parentId ? { parent_id: parentId } : { space_id: body.space_id },
      );
      intent = {
        fingerprint: digest,
        pending: true,
        pageId: crypto.randomUUID(),
        createdAt: new Date().toISOString(),
      };
      intent = await reserveOperation(storage, { key, entry: intent });
      reserved = true;
      await storage.put({
        ...(await rekeyedEntries(storage, rekeyed)),
        [key]: intent,
        [`page/${intent.pageId}`]: {
          page_id: intent.pageId,
          title: catalogTitle(body.title),
          created_at: intent.createdAt,
          updated_at: intent.createdAt,
          pending: true,
          creator: identity.principal,
          ...(typeof policy.owner_name === "string" && { owner_name: policy.owner_name }),
          ...location,
        },
      });
    }
    if (!hasCreationId(intent)) throw new Error("Missing creation page ID");
    return await completeCreation(host, request, {
      key,
      intent,
      args: body,
      resumed: reserved,
      owner,
    });
  } catch (error) {
    const response = errorResponse(error, "catalog");
    if (!reserved && response.status < 500)
      response.headers.set(FORWARD_REJECTED_HEADER, "before-intent");
    return response;
  }
}

/** The checks a new forward passes before it reserves anything: the
 * Project is this account's and live, a parent is still in it, the ACL is
 * still at the member's fence, and the member holds create_items. Returns
 * the Project policy snapshot. */
async function forwardedPolicy(
  host: CatalogCreationHost,
  identity: AuthenticatedPagesIdentity,
  body: CatalogObject,
  parentId: string | null,
) {
  const storage = host.storage;
  if (parentId) {
    const entries = await locationEntries(storage);
    const derived = entries.get(parentId) ? deriveLocation(entries, parentId) : null;
    if (!derived?.ok || derived.space_id !== body.space_id)
      throw new HttpError(
        409,
        "The parent Page is no longer in that Project",
        "parent_unavailable",
      );
  }
  const space = await storage.get<CatalogSpaceEntry>(`space/${body.space_id}`);
  if (!space || space.pending || space.deletion) throw spaceNotFound();
  const policy = await projectPolicy(host, requireSpaceIdArgument(body.space_id), host.ctx.id.name);
  if ((policy.acl?.revision ?? 0) !== body.fence) throw fenceMoved();
  requireCreateItems(policy, identity, spaceNotFound);
  return policy;
}

/** A new Page's Catalog location from create_page's space_id and
 * parent_id: `{ location, rekeyed }`. A parent implies its Project, which
 * is derived from the parent's root; naming a different Project is an
 * error. A Project alone means its top level: a root carrying its
 * space_id. Neither means a root in Your items. Only Pages and
 * Projects this account owns can hold new Pages in this build, so this
 * account's own entries settle parent, depth and sibling order, and the
 * Project record confirms the Project.
 */
export async function resolveLocation(
  host: CatalogCreationHost,
  request: Request,
  args: CatalogObject,
) {
  const storage = host.storage;
  const spaceArg =
    args.space_id === undefined || args.space_id === null
      ? null
      : requireSpaceIdArgument(args.space_id);
  const parentId =
    args.parent_id === undefined || args.parent_id === null
      ? null
      : requirePageIdArgument(args.parent_id, "parent_id");
  if (spaceArg && !parentId) {
    const entry = await storage.get<CatalogSpaceEntry>(`space/${spaceArg}`);
    if (!entry || entry.pending || entry.deletion) throw spaceNotFound();
    const response = await host.env.PROJECTS.getByName(spaceArg).fetch(
      forwarded(request, "/internal/space/read", { space_id: spaceArg }),
    );
    if (response.status === 404) throw spaceNotFound();
    if (!response.ok) throw new HttpError(503, "Project is temporarily unavailable");
  }
  if (parentId) await activeParent(host, parentId);
  const entries = await locationEntries(storage);
  if (parentId) {
    const parent = deriveLocation(entries, parentId);
    if (!parent.ok)
      throw new HttpError(
        409,
        "The parent Page's location can't be resolved",
        "parent_unavailable",
      );
    if (spaceArg && parent.space_id !== spaceArg)
      throw new HttpError(
        400,
        "parent_id is not in that Project. Omit project_id: a parent implies its Project.",
        "placement_mismatch",
      );
    // Depth is the model's: a root is at depth 1, and the new Page sits one
    // below its parent.
    if (parent.depth + 1 > MAX_DEPTH)
      throw new HttpError(
        400,
        `Pages nest at most ${MAX_DEPTH} levels deep`,
        "nesting_depth_exceeded",
      );
    const { position, rekeyed } = appendPosition(entries, parentId, undefined);
    return { location: { parent_id: parentId, position }, rekeyed };
  }
  const { position, rekeyed } = appendPosition(entries, null, undefined, spaceArg);
  return {
    location: { parent_id: null, position, ...(spaceArg && { space_id: spaceArg }) },
    rekeyed,
  };
}

/** The parent's Catalog entry when it can take a new child: owned, created
 * and not in Trash. A trash slot (even one still being reserved) counts as
 * Trash, so a child is never created under a Page that is leaving. The slot
 * is counted first, so one that went stale no longer holds the parent. */
async function activeParent(host: CatalogCreationHost, parentId: string) {
  const storage = host.storage;
  await countSlot(storage, `trash/${parentId}`, {
    current: (pageId) => host.pageLifecycle(pageId),
  });
  if (await storage.get<CatalogEntry>(`trash/${parentId}`))
    throw new HttpError(
      409,
      "The parent Page is in Trash; restore it before adding Pages under it",
      "parent_unavailable",
    );
  const parent = await storage.get<CatalogEntry>(`page/${parentId}`);
  if (!parent || parent.pending || parent.reservation)
    throw new HttpError(
      404,
      "Parent Page not found. In this build, only Pages you own can have sub-pages.",
      "parent_unavailable",
    );
  return parent;
}
