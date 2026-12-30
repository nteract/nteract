import type { LeavingMark } from "./table-access.ts";
import type { DurableObjectState, DurableObjectStorage } from "@cloudflare/workers-types";
import { titleLengthWarning } from "../model/title-length-warning.ts";
import type { AuthenticatedPagesIdentity } from "./auth.ts";
import { HttpError, json, logFailure } from "./auth.ts";
import { boundedMap } from "./bounded-map.ts";
import type { countedStorage } from "./catalog-counts.ts";
import type {
  OwnedIndexItem,
  PageIndexMark,
  SpaceCandidateSource,
  SpacePosition,
} from "./catalog-index.ts";
import {
  CatalogIndexUnavailable,
  SHORT_CURSOR_MAX_LENGTH,
  catalogIndexDatabase,
  catalogIndexEpoch,
  catalogIndexTimeouts,
  forgetIndexBookmark,
  indexReader,
  markPagesForIndex,
  markSpaceIndexDirty,
  openCursor,
  reconcileSpaceIndex,
  sealCursor,
  spaceCatalogSource,
  spaceIndexNeedsReconcile,
  spaceIndexSource,
  withTimeout,
} from "./catalog-index.ts";
import { placedCounts, projectHoldsPages } from "./catalog-location.ts";
import type { locationScanMemo } from "./catalog-scan-memo.ts";
import { catalogTitle, lifecycleIndexItem, projectLifecycle } from "./catalog.ts";
import { forwarded } from "./gateway-forward.ts";
import type { CatalogHostEnv } from "./host-env.ts";
import {
  CONTENT_IMPACT_PATH,
  contentMarker,
  projectReadBounds,
  refusalOf,
  requireAnswer,
} from "./host-support.ts";
import { fingerprint, operationKey } from "./mutations.ts";
import type { OperationEntry } from "./operation-journal.ts";
import { inspectOperation, reserveOperation } from "./operation-journal.ts";
import { invitedProjects } from "./project-invitations.ts";
import { openedProjects } from "./project-opened.ts";
import type { projectReads } from "./project-read-memo.ts";
import { accessBasis } from "./project-read-memo.ts";
import { serialQueueBounds } from "./serial-queue.ts";
import { timingFor } from "./server-timing.ts";
import type {
  SpaceCreationEvent,
  SpaceCreationState,
  SpaceDeletionEffect,
  SpaceDeletionEvent,
  SpaceDeletionPhase,
  SpaceDeletionState,
  SpaceUpdateEvent,
  SpaceUpdateState,
} from "./space-lifecycle.ts";
import {
  PROJECT_NOT_EMPTY,
  SPACE_CREATION_STATES,
  SPACE_DELETION_STATES,
  SPACE_UPDATE_STATES,
  spaceCreationEffect,
  spaceCreationTransition,
  spaceDeletion,
  spaceUpdateEffect,
  spaceUpdateTransition,
} from "./space-lifecycle.ts";
import type { SpaceRecord } from "./spaces.ts";
import {
  SPACE_LIMIT,
  newSpaceId,
  projectContentMarkdown,
  requireSpaceIdArgument,
  spaceNotFound,
  validateSpaceDeletion,
  validateSpaceInput,
} from "./spaces.ts";

export interface CatalogSpacesHost {
  ctx: DurableObjectState;
  env: CatalogHostEnv;
  readonly storage: ReturnType<typeof countedStorage<DurableObjectStorage>>;
  projectReads: ReturnType<typeof projectReads>;
  scans: ReturnType<typeof locationScanMemo>;
  events(options: { cleanup: true }): { projectGone(projectId: string): Promise<void> } | null;
  locationShape(): Promise<unknown>;
  requirePageRoom(limit: number): Promise<void>;
  indexInBackground(principal: string, items: OwnedIndexItem[], marks: PageIndexMark[]): void;
}

export type CatalogObject = Record<string, unknown>;

export function catalogObject(value: unknown): value is CatalogObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function catalogFields(value: unknown): CatalogObject {
  if (!catalogObject(value)) throw new HttpError(400, "Expected a JSON object");
  return value;
}

export type Creation = OperationEntry & { pageId: string; receipt?: CatalogObject };

export function hasCreationId(entry: OperationEntry): entry is Creation {
  return (
    typeof entry.pageId === "string" &&
    (entry.receipt === undefined || catalogObject(entry.receipt))
  );
}

export type CatalogSpaceEntry = Pick<
  SpaceRecord,
  "space_id" | "title" | "description" | "document_id" | "created_at" | "updated_at" | "pending"
> & { deletion?: string };

export type ProjectMetadata = Pick<
  SpaceRecord,
  "space_id" | "title" | "description" | "created_at" | "updated_at"
>;

export function isProjectMetadata(value: unknown): value is ProjectMetadata {
  return (
    catalogObject(value) &&
    typeof value.space_id === "string" &&
    typeof value.title === "string" &&
    (value.description === undefined || typeof value.description === "string") &&
    typeof value.created_at === "string" &&
    typeof value.updated_at === "string"
  );
}

export type ProjectCreation = Creation & {
  spaceId: string;
  phase?: SpaceCreationState;
  space?: ProjectMetadata;
  title?: string;
  contentTitle?: string;
  description?: string;
  createdAt: string;
};

export type ProjectDeletion = OperationEntry & {
  spaceId: string;
  documentId: string;
  deletionId: string;
  previewToken: string;
  trashKey: string;
  phase: SpaceDeletionPhase;
  heads?: string[] | null;
  purge?: { key: string; token: string };
  contentRevision?: number;
  receipt?: CatalogObject;
};

export type DeletionRun = {
  request: Request;
  key: string;
  intent: ProjectDeletion;
  principal: string | null;
  reply?: Response;
};

export function projectCreation(entry: OperationEntry): entry is ProjectCreation {
  return (
    hasCreationId(entry) &&
    (entry.space === undefined || isProjectMetadata(entry.space)) &&
    (entry.contentTitle === undefined || typeof entry.contentTitle === "string") &&
    (entry.description === undefined || typeof entry.description === "string") &&
    (entry.title === undefined || typeof entry.title === "string") &&
    typeof entry.spaceId === "string" &&
    typeof entry.createdAt === "string" &&
    (entry.phase === undefined || SPACE_CREATION_STATES.some((phase) => phase === entry.phase))
  );
}

export type ProjectUpdate = OperationEntry & {
  spaceId: string;
  expectedRevision?: unknown;
  // Absent on an intent stored before updates had phases: `reserved`.
  phase?: SpaceUpdateState;
  previousTitle?: string;
  receipt?: CatalogObject;
};

export function projectUpdate(entry: OperationEntry): entry is ProjectUpdate {
  return (
    typeof entry.spaceId === "string" &&
    (entry.receipt === undefined || catalogObject(entry.receipt)) &&
    (entry.previousTitle === undefined || typeof entry.previousTitle === "string") &&
    (entry.phase === undefined || SPACE_UPDATE_STATES.some((phase) => phase === entry.phase))
  );
}

export function projectDeletion(entry: OperationEntry): entry is ProjectDeletion {
  return (
    typeof entry.spaceId === "string" &&
    typeof entry.documentId === "string" &&
    typeof entry.deletionId === "string" &&
    typeof entry.previewToken === "string" &&
    typeof entry.trashKey === "string" &&
    (entry.heads == null ||
      (Array.isArray(entry.heads) && entry.heads.every((head) => typeof head === "string"))) &&
    (entry.contentRevision === undefined || typeof entry.contentRevision === "number") &&
    (entry.receipt === undefined || catalogObject(entry.receipt)) &&
    (entry.purge === undefined ||
      (catalogObject(entry.purge) &&
        typeof entry.purge.key === "string" &&
        typeof entry.purge.token === "string")) &&
    SPACE_DELETION_STATES.some((phase) => phase === entry.phase)
  );
}

export async function createSpace(
  host: CatalogSpacesHost,
  request: Request,
  identity: AuthenticatedPagesIdentity,
  args: CatalogObject,
  limit: number,
) {
  const storage = host.storage;
  const { title, description } = validateSpaceInput(args, { creating: true });
  // Input is sound: the shape pass runs first, as for every queued write.
  await host.locationShape();
  const key = await operationKey(args, identity, "catalog");
  const digest = await fingerprint("create_space", args, identity);
  const inspected = await inspectOperation(storage, { key, digest });
  let intent = inspected.entry;
  if (intent && !intent.pending) {
    await storage.sync();
    return json(intent.receipt);
  }
  if (!intent) {
    const spaces = await storage.list<CatalogSpaceEntry>({
      prefix: "space/",
      limit: SPACE_LIMIT + 1,
    });
    if (spaces.size >= SPACE_LIMIT)
      throw new HttpError(
        409,
        `This prototype permits ${SPACE_LIMIT} Projects per account`,
        "project_capacity",
      );
    await host.requirePageRoom(limit);
    const createdAt = new Date().toISOString();
    intent = await reserveOperation(storage, {
      key,
      entry: {
        fingerprint: digest,
        pending: true,
        spaceId: newSpaceId(),
        pageId: crypto.randomUUID(),
        phase: "reserved",
        createdAt,
        title,
        description: description ?? "",
      },
    });
    // The intent, the Space entry and the content document's quota slot
    // commit together. A crash after this resumes from the same IDs.
    await storage.put({
      [key]: intent,
      [`space/${intent.spaceId}`]: {
        space_id: intent.spaceId,
        title,
        description: intent.description,
        document_id: intent.pageId,
        created_at: createdAt,
        updated_at: createdAt,
        pending: true,
      },
      [`page/${intent.pageId}`]: {
        page_id: intent.pageId,
        title: catalogTitle(title),
        created_at: createdAt,
        updated_at: createdAt,
        pending: true,
        ...contentMarker(intent.spaceId),
      },
    });
  }
  if (!projectCreation(intent)) throw new Error("Invalid project creation journal entry");
  return completeSpaceCreation(host, request, key, intent, identity.principal);
}

/** Run the creation lifecycle from its persisted state. Each effect is
 * idempotent; its outcome is persisted with the next state before the
 * following effect starts, so a retry resumes where the last one stopped. */
export async function completeSpaceCreation(
  host: CatalogSpacesHost,
  request: Request,
  key: string,
  intent: ProjectCreation,
  principal: string,
) {
  const storage = host.storage;
  intent.phase ??= "reserved";
  for (let effect = spaceCreationEffect(intent.phase); effect; ) {
    let event: SpaceCreationEvent;
    if (effect === "create_space_record") {
      const response = await host.env.PROJECTS.getByName(intent.spaceId).fetch(
        forwarded(request, "/internal/space/create", {
          space_id: intent.spaceId,
          title: intent.title,
          description: intent.description,
          document_id: intent.pageId,
        }),
      );
      if (!response.ok) return response;
      const space: unknown = await response.json();
      if (!isProjectMetadata(space)) throw new Error("Invalid created Project metadata");
      intent.space = space;
      event = "space_recorded";
    } else if (effect === "create_content_document") {
      const response = await host.env.PAGES.getByName(intent.pageId).fetch(
        forwarded(request, "/internal/create", {
          page_id: intent.pageId,
          title: intent.title,
          markdown: projectContentMarkdown(intent.description),
        }),
      );
      if (!response.ok) return response;
      const content: unknown = await response.json();
      if (!catalogObject(content) || typeof content.title !== "string")
        throw new Error("Invalid created content title");
      intent.contentTitle = content.title;
      event = "content_created";
    } else {
      const space = intent.space;
      if (!space) throw new Error("Missing created project record");
      const tooLong = titleLengthWarning(intent.title, "project");
      intent.receipt = { ...space, ...(tooLong && { warnings: [tooLong] }) };
      const content = {
        page_id: intent.pageId,
        title: catalogTitle(intent.contentTitle),
        created_at: intent.createdAt,
        updated_at: intent.createdAt,
        ...contentMarker(intent.spaceId),
      };
      // Marked before its entry, as a creation is.
      const marks = await markPagesForIndex(host.env, storage, [intent.pageId]);
      await storage.put({
        [`space/${intent.spaceId}`]: {
          space_id: intent.spaceId,
          title: space.title,
          description: space.description,
          document_id: intent.pageId,
          created_at: space.created_at,
          updated_at: space.updated_at,
        },
        [`page/${intent.pageId}`]: content,
      });
      host.indexInBackground(principal, [{ entry: content, state: "active" }], marks);
      await markSpaceIndexDirty(storage);
      intent.pending = false;
      event = "committed";
    }
    ({ state: intent.phase, effect } = spaceCreationTransition(intent.phase, event));
    await storage.put(key, intent);
  }
  await storage.sync();
  return json(intent.receipt);
}

export async function updateSpace(
  host: CatalogSpacesHost,
  request: Request,
  identity: AuthenticatedPagesIdentity,
  args: CatalogObject,
) {
  const storage = host.storage;
  validateSpaceInput(args, { creating: false });
  await host.locationShape();
  const key = await operationKey(args, identity, "catalog");
  const digest = await fingerprint("update_space", args, identity);
  const inspected = await inspectOperation(storage, { key, digest });
  let intent = inspected.entry;
  if (intent && !intent.pending) {
    await storage.sync();
    return json(intent.receipt);
  }
  // The intent records its revision fence before the Space sees the
  // request. Every attempt carries that fence, so once the Space moves past
  // it the request can never apply again, even after the Space has evicted
  // this key's receipt.
  if (!intent) {
    const known =
      typeof args.space_id === "string"
        ? await storage.get<CatalogSpaceEntry>(`space/${args.space_id}`)
        : undefined;
    intent = await reserveOperation(storage, {
      key,
      entry: {
        fingerprint: digest,
        pending: true,
        spaceId: args.space_id,
        expectedRevision: args.expected_revision,
        phase: "reserved" satisfies SpaceUpdateState,
        // The title this update replaces, for a resumed retitle to tell an
        // untouched content title from one someone changed since.
        ...(known && !known.pending && { previousTitle: known.title }),
      },
    });
    await storage.put(key, intent);
  }
  if (!projectUpdate(intent)) throw new Error("Invalid Project update journal entry");
  const spaceId = intent.spaceId;
  // The intent was stored by an earlier attempt, which may have stopped
  // anywhere after it.
  const resumed = inspected.entry !== undefined;
  intent.phase ??= "reserved";
  for (let effect = spaceUpdateEffect(intent.phase); effect; ) {
    let event: SpaceUpdateEvent;
    if (effect === "update_space_record") {
      const response = await host.env.PROJECTS.getByName(spaceId).fetch(
        forwarded(request, "/internal/space/update", {
          space_id: spaceId,
          // The Space keys its receipt as this Catalog does: by account and nonce.
          nonce: args.nonce,
          expected_revision: intent.expectedRevision,
          ...(args.title !== undefined && { title: args.title }),
          ...(args.description !== undefined && { description: args.description }),
        }),
      );
      if (response.status >= 400 && response.status < 500) {
        const failure = await response.json();
        // A retry past its fence may already have applied before its receipt
        // was evicted, or lost to a newer change. Either way it must not apply
        // now; the outcome is the Space as it is.
        if (resumed && failure.code === "project_revision_conflict") {
          const current = await host.env.PROJECTS.getByName(spaceId).fetch(
            forwarded(request, "/internal/space/read", { space_id: spaceId }),
          );
          if (!current.ok) return current;
          intent.receipt = { superseded: true, applied: false, space: await current.json() };
          intent.pending = false;
          await storage.put(key, intent);
          await storage.sync();
          return json(intent.receipt);
        }
        // Otherwise the Space rejected input, access or a stale fence before
        // changing anything; the key is free for a corrected request.
        await storage.delete(key);
        await storage.sync();
        return json(failure, response.status);
      }
      if (!response.ok) return response;
      const receipt: unknown = await response.json();
      if (!catalogObject(receipt) || typeof receipt.updated_at !== "string")
        throw new Error("Invalid Project update receipt");
      intent.receipt = receipt;
      const entry = await storage.get<CatalogSpaceEntry>(`space/${spaceId}`);
      if (entry && !entry.pending && entry.updated_at <= receipt.updated_at) {
        await storage.put(`space/${spaceId}`, {
          ...entry,
          title: receipt.title,
          description: receipt.description,
          updated_at: receipt.updated_at,
        });
        await markSpaceIndexDirty(storage);
      }
      event = "space_updated";
    } else {
      if (args.title !== undefined) {
        const warning = await retitleContent(host, request, intent, resumed);
        if (warning && intent.receipt)
          intent.receipt = {
            ...intent.receipt,
            warnings: [...receiptWarnings(intent.receipt), warning],
          };
      }
      intent.pending = false;
      event = "content_settled";
    }
    ({ state: intent.phase, effect } = spaceUpdateTransition(intent.phase, event));
    await storage.put(key, intent);
  }
  await storage.sync();
  return json(intent.receipt);
}

const receiptWarnings = (receipt: CatalogObject): unknown[] =>
  Array.isArray(receipt.warnings) ? receipt.warnings : [];

/** How many times a retitle reads the content again after another edit
 * moved it between the read and the write. */
const RETITLE_ATTEMPTS = 3;

/**
 * update_project's `retitle_content` effect: give the Project's content
 * document the title the Space now holds, with the caller's credentials.
 * Returns nothing when the content has that title, or when a resumed update
 * finds a newer rename: a later update_project, or a content title that is
 * neither this update's nor the one it replaced. Returns an advisory warning when the content refuses the edit:
 * the Project is renamed either way. Throws when the outcome is open, so
 * the intent stays at `space_updated` for the retry.
 */
async function retitleContent(
  host: CatalogSpacesHost,
  request: Request,
  intent: ProjectUpdate,
  resumed: boolean,
): Promise<CatalogObject | undefined> {
  const receipt = intent.receipt;
  if (!receipt || typeof receipt.title !== "string") return;
  const title = receipt.title;
  const entry = await host.storage.get<CatalogSpaceEntry>(`space/${intent.spaceId}`);
  if (!entry || entry.pending || entry.deletion) return;
  if (resumed) {
    // Time passed since the Space took this update. A newer update_project
    // owns the title. The Space's own title is no guide: while the content
    // keeps the old title, its projection puts that title back on the Space.
    const current = await host.env.PROJECTS.getByName(intent.spaceId).fetch(
      forwarded(request, "/internal/space/read", { space_id: intent.spaceId }),
    );
    if (current.status >= 500) throw new HttpError(503, "Project unavailable; retry");
    const space: unknown = current.ok ? await current.json() : undefined;
    if (!current.ok) await current.body?.cancel();
    if (!catalogObject(space) || space.revision !== receipt.revision) return;
  }
  const page = host.env.PAGES.getByName(entry.document_id);
  const tool = (operation: string, toolArgs: CatalogObject) =>
    page.fetch(
      forwarded(request, "/internal/tool", {
        operation,
        arguments: { page_id: entry.document_id, ...toolArgs },
      }),
    );
  const unchanged = (code: unknown) => ({
    code: "project_header_title_unchanged",
    ...(typeof code === "string" && { reason: code }),
    suggested_action:
      "The Project was renamed, but its header still shows the old title. Set it with edit_page (project_id, set_title).",
  });
  for (let attempt = 0; attempt < RETITLE_ATTEMPTS; attempt++) {
    const read = await tool("read_page", { include_content: false, comments: "none" });
    if (read.status >= 500) throw new HttpError(503, "Project content unavailable; retry");
    const content: unknown = await read.json();
    if (!read.ok || !catalogObject(content))
      return unchanged(catalogObject(content) && content.code);
    if (content.title === title) return;
    // Someone retitled the content since this update began: theirs is newer.
    if (resumed && content.title !== intent.previousTitle) return;
    // A new nonce each time: the revision differs, and writing a title the
    // content already has changes nothing.
    const edited = await tool("edit_page", {
      revision: content.revision,
      nonce: `pu_${crypto.randomUUID()}`,
      operations: [{ op: "set_title", title }],
    });
    if (edited.ok) {
      await edited.body?.cancel();
      return;
    }
    if (edited.status >= 500) throw new HttpError(503, "Project content unavailable; retry");
    const failure: unknown = await edited.json();
    const code = catalogObject(failure) ? failure.code : undefined;
    if (code !== "stale_revision") return unchanged(code);
  }
  throw new HttpError(503, "Project content kept changing; retry");
}

/**
 * delete_project. Only the owner's Catalog holds the Project's `space/`
 * entry; anyone else is refused as update_project refuses them. A Project
 * that still holds a Page, active, being created or in Trash, is refused.
 * A preview reads and reserves nothing. A confirm runs the spaceDeletion
 * machine (space-lifecycle.ts) from its intent's persisted phase, so an
 * exact retry resumes or replays it.
 */
export async function deleteSpace(
  host: CatalogSpacesHost,
  request: Request,
  identity: AuthenticatedPagesIdentity,
  args: CatalogObject,
) {
  const storage = host.storage;
  const action = validateSpaceDeletion(args);
  const spaceId = requireSpaceIdArgument(args.space_id);
  let key;
  let digest;
  let inspected;
  if (action === "confirm") {
    await host.locationShape();
    key = await operationKey(args, identity, "catalog");
    digest = await fingerprint("delete_project", args, identity);
    inspected = await inspectOperation(storage, { key, digest });
    const recorded = inspected.entry;
    if (recorded && !recorded.pending) {
      await storage.sync();
      return json(recorded.receipt);
    }
    if (recorded) {
      if (!projectDeletion(recorded)) throw new Error("Invalid project deletion journal entry");
      return await runSpaceDeletion(host, request, key, recorded);
    }
  }
  const entry = await storage.get<CatalogSpaceEntry>(`space/${spaceId}`);
  if (!entry || entry.deletion) return await spaceDeletionRefusal(host, request, spaceId);
  if (entry.pending)
    throw new HttpError(
      409,
      "This Project is still being created. Retry create_project with the same nonce and arguments.",
      "project_pending",
    );
  if (await projectHoldsPages(storage, spaceId)) {
    const { status, body } = PROJECT_NOT_EMPTY;
    return json(body, status);
  }
  if (action === "preview") return await previewSpaceDeletion(host, request, entry);
  if (!key || !digest || typeof args.preview_token !== "string")
    throw new Error("Missing confirmed deletion key or token");
  const intent = await reserveOperation(storage, {
    key,
    entry: {
      fingerprint: digest,
      pending: true,
      spaceId,
      documentId: entry.document_id,
      // Names this deletion to the Space, which holds it while it runs.
      deletionId: crypto.randomUUID(),
      previewToken: args.preview_token,
      // The content's Trash request key, fixed so a resumed trash replays.
      trashKey: `pd_${crypto.randomUUID()}`,
      phase: "reserved" as const,
      createdAt: new Date().toISOString(),
    },
  });
  await storage.put(key, intent);
  return await runSpaceDeletion(host, request, key, intent);
}

/** The refusal for a Project this Catalog doesn't own: the owner-only
 * refusal for a member, and a missing Project for everyone else. */
export async function spaceDeletionRefusal(
  host: CatalogSpacesHost,
  request: Request,
  spaceId: string,
): Promise<never> {
  const response = await host.env.PROJECTS.getByName(spaceId).fetch(
    forwarded(request, "/internal/space/read", { space_id: spaceId, claim: false }),
  );
  await response.body?.cancel();
  if (response.ok) throw new HttpError(403, "Only the Project owner can delete it");
  if (response.status >= 500) throw new HttpError(503, "Project is temporarily unavailable");
  throw spaceNotFound();
}

/** What the owner's content document holds now: its heads, its discussion and
 * the live tables that go with it. `tables` marks those tables as it reads them
 * (table-access.ts LeavingMark). */
export function contentImpact(
  host: CatalogSpacesHost,
  request: Request,
  documentId: string,
  tables: LeavingMark = "look",
) {
  return host.env.PAGES.getByName(documentId).fetch(
    forwarded(request, CONTENT_IMPACT_PATH, { page_id: documentId, tables }),
  );
}

/** delete_project's preview: what the deletion removes, from the Space and
 * the content document, and the Space's token bound to both. */
export async function previewSpaceDeletion(
  host: CatalogSpacesHost,
  request: Request,
  entry: CatalogSpaceEntry,
) {
  const content = await contentImpact(host, request, entry.document_id);
  if (!content.ok) return content;
  const {
    revision,
    heads,
    comment_heads,
    comment_threads,
    comment_count,
    live_tables,
    content_tables,
  } = await content.json();
  const response = await host.env.PROJECTS.getByName(entry.space_id).fetch(
    forwarded(request, "/internal/space/delete", {
      space_id: entry.space_id,
      step: "preview",
      content_revision: revision,
      heads,
      comment_heads,
      content_tables,
    }),
  );
  if (!response.ok) return response;
  const { preview_token, preview_expires_at, ...space } = await response.json();
  // The preview token binds the content's heads; the agent needs none.
  return json({
    ...space,
    comment_threads,
    comment_count,
    ...(live_tables && { live_tables }),
    preview_token,
    preview_expires_at,
  });
}

/** Step the spaceDeletion machine from the intent's phase and run its
 * effects until it answers. A failure that leaves the outcome open throws,
 * and the intent stays at its last persisted phase for the retry. */
export async function runSpaceDeletion(
  host: CatalogSpacesHost,
  request: Request,
  key: string,
  intent: ProjectDeletion,
) {
  const run: DeletionRun = { request, key, intent, principal: host.ctx.id.name ?? null };
  let state: SpaceDeletionState = { name: intent.phase };
  let event: SpaceDeletionEvent = { type: "resume" };
  for (;;) {
    const result = spaceDeletion.step(state, event);
    let next;
    for (const effect of result.effects)
      next = (await runDeletionEffect(host, run, effect)) ?? next;
    if (result.response) {
      if ("reply" in result.response && result.response.reply === "receipt")
        return json(intent.receipt);
      if ("reply" in result.response) {
        if (!run.reply) throw new Error("A Project deletion has no reply to give");
        return run.reply;
      }
      return json(result.response.body, result.response.status);
    }
    if (!next) throw new Error("A Project deletion stopped without an answer");
    ({ state } = result);
    event = next;
  }
}

/** The content isn't being deleted after all, so its tables aren't leaving it. A
 * mark that stays runs out by itself. */
async function keepTables(host: CatalogSpacesHost, { request, intent }: DeletionRun) {
  const answer = await contentImpact(host, request, intent.documentId, "stay").catch(() => null);
  await answer?.body?.cancel();
}

export async function runDeletionEffect(
  host: CatalogSpacesHost,
  run: DeletionRun,
  effect: SpaceDeletionEffect,
): Promise<SpaceDeletionEvent | undefined> {
  const storage = host.storage;
  const { request, key, intent } = run;
  const spaceKey = `space/${intent.spaceId}`;
  const page = host.env.PAGES.getByName(intent.documentId);
  const space = (body: CatalogObject) =>
    host.env.PROJECTS.getByName(intent.spaceId).fetch(
      forwarded(request, "/internal/space/delete", {
        space_id: intent.spaceId,
        deletion_id: intent.deletionId,
        ...body,
      }),
    );
  switch (effect.type) {
    case "close_space": {
      // Resumed after a crash, the Project may have gained a Page.
      if (await projectHoldsPages(storage, intent.spaceId))
        return { type: "closed", ok: false, refusal: "not_empty" };
      const content = await contentImpact(host, request, intent.documentId, "leave");
      if (!content.ok) {
        await requireAnswer(content);
        run.reply = content;
        return { type: "closed", ok: false, refusal: "space" };
      }
      const { revision, heads, comment_heads, content_tables, live_tables } = await content.json();
      const closed = await space({
        step: "close",
        content_revision: revision,
        heads,
        comment_heads,
        content_tables,
        preview_token: intent.previewToken,
      });
      if (!closed.ok) {
        await requireAnswer(closed);
        if (live_tables) await keepTables(host, run);
        run.reply = closed;
        return { type: "closed", ok: false, refusal: "space" };
      }
      // The heads the Space recorded when it closed, which a repeated close
      // answers too: the trash compares against exactly these.
      const recorded = await closed.json();
      intent.heads = recorded.heads;
      intent.commentHeads = recorded.comment_heads;
      return { type: "closed", ok: true };
    }
    case "hide_project": {
      const entry = await storage.get<CatalogSpaceEntry>(spaceKey);
      if (entry && entry.deletion !== intent.deletionId)
        await storage.put(spaceKey, { ...entry, deletion: intent.deletionId });
      await markSpaceIndexDirty(storage);
      return;
    }
    case "show_project": {
      const entry = await storage.get<CatalogSpaceEntry>(spaceKey);
      if (entry?.deletion === intent.deletionId) {
        const { deletion: _deletion, ...shown } = entry;
        await storage.put(spaceKey, shown);
        await markSpaceIndexDirty(storage);
      }
      return;
    }
    case "persist":
      intent.phase = effect.state;
      if (effect.state === "deleted") {
        intent.pending = false;
        intent.receipt = { space_id: intent.spaceId, deleted: true };
      }
      await storage.put(key, intent);
      return;
    case "trash_content": {
      const response = await page.fetch(
        forwarded(request, "/internal/trash", {
          page_id: intent.documentId,
          nonce: intent.trashKey,
          // Null heads: the content's documents weren't opened, and the
          // trash applies only while that holds.
          ...(intent.heads && { base_heads: intent.heads }),
          base_comment_heads: intent.commentHeads,
        }),
      );
      if (response.ok) {
        // The purge applies only at the revision this trash reached.
        intent.contentRevision = (await response.json()).current.revision;
        return { type: "trashed", outcome: "trashed" };
      }
      if (response.status === 404) return { type: "trashed", outcome: "missing" };
      const failure = await refusalOf(response);
      if (failure.code === "stale_revision") return { type: "trashed", outcome: "changed" };
      throw failure;
    }
    case "reopen_space": {
      const response = await space({ step: "reopen" });
      if (!response.ok) throw await refusalOf(response);
      await keepTables(host, run);
      return { type: "reopened" };
    }
    case "purge_content":
      for (let previewed = false; ; previewed = true) {
        if (!intent.purge) {
          const preview = await page.fetch(
            forwarded(request, "/internal/purge", {
              page_id: intent.documentId,
              action: "preview",
            }),
          );
          if (preview.status === 404) return { type: "purged" };
          if (!preview.ok) throw await refusalOf(preview);
          // Kept with the intent: a resumed confirm repeats the same
          // payload, so the Page replays a purge it already applied.
          intent.purge = {
            key: `pd_${crypto.randomUUID()}`,
            token: (await preview.json()).preview_token,
          };
          await storage.put(key, intent);
        }
        const confirmed = await page.fetch(
          forwarded(request, "/internal/purge", {
            page_id: intent.documentId,
            action: "confirm",
            preview_token: intent.purge.token,
            nonce: intent.purge.key,
            expected_revision: intent.contentRevision,
          }),
        );
        if (confirmed.status === 404) return { type: "purged" };
        if (confirmed.ok) {
          if ((await confirmed.json()).current?.state === "deleted") return { type: "purged" };
          throw new HttpError(503, "The Project's content was not deleted; retry");
        }
        const failure = await refusalOf(confirmed);
        // A stored preview that expired was refused before anything
        // changed: preview once more under a new key.
        if (failure.code !== "purge_preview_invalid" || previewed) throw failure;
        delete intent.purge;
        await storage.put(key, intent);
      }
    case "forget_catalog": {
      // The content is permanently gone. Unlike hide_project, this step
      // cannot roll back, and a retry can safely end the subscriptions again.
      await host.events({ cleanup: true })?.projectGone(intent.spaceId);
      const now = new Date().toISOString();
      const current = { state: "deleted", revision: (intent.contentRevision ?? 0) + 1 };
      const item = await lifecycleIndexItem(storage, intent.documentId, current, now);
      const marks = item ? await markPagesForIndex(host.env, storage, [intent.documentId]) : [];
      // The deletion tombstone lands with the content's entry removal, so a
      // late title projection never lists the content again.
      await projectLifecycle(storage, intent.documentId, current, { marked: true, now });
      await storage.delete(spaceKey);
      await markSpaceIndexDirty(storage);
      if (item && run.principal) host.indexInBackground(run.principal, [item], marks);
      return { type: "forgotten" };
    }
    case "remove_space": {
      const response = await space({ step: "delete" });
      if (!response.ok) throw await refusalOf(response);
      return { type: "removed" };
    }
    case "release":
      await storage.delete(key);
      await storage.sync();
      return;
    case "sync":
      await storage.sync();
      return;
  }
  throw new Error("Unknown Project deletion effect");
}

/** Project a renamed Project content document's title to the Project host,
 * the owner's `space/` entry and the D1 space index. Throws 503 when the
 * Project host is unavailable so the Page host's title projection retries. */
export async function projectSpaceTitle(
  host: CatalogSpacesHost,
  spaceId: string,
  documentId: string,
  title: string,
  observedAt: string,
): Promise<void> {
  const spaceKey = `space/${spaceId}`;
  const entry = await host.storage.get<CatalogSpaceEntry>(spaceKey);
  if (
    !entry ||
    entry.pending ||
    entry.deletion ||
    entry.updated_at > observedAt ||
    entry.title === title
  )
    return;
  let nextTitle = title;
  let nextUpdatedAt = observedAt;
  if (host.env.PROJECTS) {
    const response = await withTimeout(
      host.env.PROJECTS.getByName(spaceId).fetch(
        new Request("https://pages.internal/internal/space/projection", {
          method: "POST",
          body: JSON.stringify({
            space_id: spaceId,
            document_id: documentId,
            title,
            observed_at: observedAt,
          }),
        }),
      ),
      serialQueueBounds.projectionMs,
      "Project title projection timed out",
    );
    if (response.status >= 500) throw new HttpError(503, "Project unavailable");
    if (!response.ok) {
      await response.body?.cancel?.();
      return;
    }
    const projected = catalogFields(await response.json());
    if (typeof projected.title === "string") nextTitle = projected.title;
    if (typeof projected.updated_at === "string") nextUpdatedAt = projected.updated_at;
  }
  if (entry.title === nextTitle && entry.updated_at >= nextUpdatedAt) return;
  await host.storage.put(spaceKey, {
    ...entry,
    title: nextTitle,
    updated_at: nextUpdatedAt,
  });
  await markSpaceIndexDirty(host.storage);
  host.projectReads.evict(spaceId);
}

/** The Space record answers with the caller's credentials. This account's
 * own entry only says whether its creation finished. */
export async function getSpace(host: CatalogSpacesHost, request: Request, args: CatalogObject) {
  const spaceId = requireSpaceIdArgument(args.space_id);
  if (Object.keys(args).some((name) => name !== "space_id"))
    throw new HttpError(400, "get_project takes only project_id");
  const entry = await host.storage.get<CatalogSpaceEntry>(`space/${spaceId}`);
  if (entry?.pending)
    throw new HttpError(
      409,
      "This Project is still being created. Retry create_project with the same nonce and arguments.",
      "project_pending",
    );
  const response = await host.env.PROJECTS.getByName(spaceId).fetch(
    forwarded(request, "/internal/space/read", { space_id: spaceId, opened: true }),
  );
  if (!response.ok) return response;
  const space = await response.json();
  if (entry && entry.updated_at < space.updated_at) {
    await host.storage.put(`space/${spaceId}`, {
      ...entry,
      title: space.title,
      description: space.description,
      updated_at: space.updated_at,
    });
    await markSpaceIndexDirty(host.storage);
  }
  return json(space);
}

/**
 * `spaces` with `page_count` on each one this account owns: its active Pages
 * at any depth, from this Catalog's own entries. A Project another account
 * owns carries none, since only its owner's Catalog knows its Pages.
 */
async function withPageCounts<Space extends { space_id: string; owner?: unknown }>(
  host: CatalogSpacesHost,
  principal: string,
  spaces: Space[],
  timing: ReturnType<typeof timingFor>,
): Promise<(Space & { page_count?: number })[]> {
  if (!spaces.some((space) => space.owner === principal)) return spaces;
  const { scan, token } = await timing.measure("scan", () => host.scans.read(host.storage));
  const { projects } = placedCounts(token, scan.entries);
  return spaces.map((space) =>
    space.owner === principal ? { ...space, page_count: projects.get(space.space_id) ?? 0 } : space,
  );
}

/** Only the owner's Catalog holds a `space/` entry. It supplies listing
 * metadata, never a revision for writes or permission to open the Project. */
function ownedSummary(entry: CatalogSpaceEntry, principal: string) {
  if (entry.pending || entry.deletion) return null;
  return {
    space_id: entry.space_id,
    role: "owner",
    owner: principal,
    title: entry.title,
    description: entry.description ?? "",
    document_id: entry.document_id,
    created_at: entry.created_at,
    updated_at: entry.updated_at,
  };
}

/** Owned and shared Projects, newest change first. Without sharing hints,
 * D1 rows can choose candidates for this account's own `space/` entries.
 *
 * Without `repair` the entries choose too, and D1's rows are neither read nor
 * written. A listing outside the Catalog's queue must not repair them: its
 * entries could be older than a repair that ran meanwhile, and would undo it. */
export async function listSpaces(
  host: CatalogSpacesHost,
  request: Request,
  identity: AuthenticatedPagesIdentity,
  args: CatalogObject,
  { repair = true }: { repair?: boolean } = {},
) {
  const storage = host.storage;
  if (!args || typeof args !== "object" || Array.isArray(args))
    throw new HttpError(400, "Invalid list arguments", "invalid_list_arguments");
  const limit = args.limit ?? 50;
  if (
    typeof limit !== "number" ||
    (args.limit !== undefined && !Number.isSafeInteger(args.limit)) ||
    limit < 1 ||
    limit > 100
  )
    throw new HttpError(400, "limit must be an integer from 1 to 100", "invalid_list_arguments");
  if (args.cursor !== undefined && args.cursor !== null && typeof args.cursor !== "string")
    throw new HttpError(400, "Invalid cursor; restart from the first page", "invalid_cursor");
  const timing = timingFor(request);
  // One Project host read, timed as a `space_read` run.
  const readSpace = (spaceId: string) =>
    timing.measure("space_read", () =>
      host.env.PROJECTS.getByName(spaceId).fetch(
        forwarded(request, "/internal/space/read", { space_id: spaceId }),
      ),
    );
  for (const spaceId of await timing.measure("invites", () =>
    invitedProjects(host.env, identity, timing),
  )) {
    // A read here may claim the invitation on the Project's side, so it
    // runs on every listing and is never answered from memory.
    // An invitation is an untrusted candidate, not an existing membership.
    // Capacity conflicts or unavailable candidate hosts must not prevent
    // this account from listing unrelated Projects. The next listing retries.
    try {
      const response = await readSpace(spaceId);
      await response.body?.cancel();
    } catch {
      // Nothing from a failed candidate, including its title, is disclosed.
    }
  }
  const endDiscovery = timing.start("discovery");
  const discovered = await storage.list<{ space_id: string; owner: string }>({
    prefix: "project-discovery/",
  });
  const opened = await openedProjects(storage);
  endDiscovery();
  const hasHints = discovered.size > 0 || opened.length > 0;
  // Both paths repair the owner's projection. With hints we already have
  // all candidates, so a clean index needn't open D1.
  const prepareIndex = async () => {
    const epoch = catalogIndexEpoch(host.env);
    if (!epoch || !repair) return;
    try {
      if (hasHints && !(await spaceIndexNeedsReconcile(storage, epoch))) return;
      const db = await timing.measure("d1_open", () =>
        withTimeout(catalogIndexDatabase(host.env, host.ctx), catalogIndexTimeouts.read),
      );
      await timing.measure("reconcile", () =>
        reconcileSpaceIndex({ db, storage, principal: identity.principal, epoch }),
      );
      if (!hasHints)
        return spaceIndexSource(
          await indexReader(db, storage, epoch),
          { principal: identity.principal },
          timing,
        );
    } catch (error) {
      logFailure(error, "catalog-index");
      await forgetIndexBookmark(storage);
    }
    return undefined;
  };
  if (hasHints) {
    // Hints supply IDs only. An owned entry takes precedence even when
    // pending or deleting, so a duplicate hint cannot make it visible.
    const candidates = new Set([...discovered.values(), ...opened].map((hint) => hint.space_id));
    const owned = [];
    for (const entry of (await storage.list<CatalogSpaceEntry>({ prefix: "space/" })).values()) {
      candidates.delete(entry.space_id);
      const space = ownedSummary(entry, identity.principal);
      if (space) owned.push(space);
    }
    const basis = accessBasis(identity);
    // Each Project is its own host, so the reads run
    // `projectReadBounds.concurrency` at a time: a listing waits about as
    // long as its slowest reads, not their sum. The answers are sorted
    // below, so the order they arrive in decides nothing. `space_read`
    // still sums every read, so it can exceed the listing's own time.
    const readCandidate = async (spaceId: string) => {
      const kept = host.projectReads.lookup(spaceId, basis, Date.now());
      if (isProjectMetadata(kept)) {
        timing.count("space_memo");
        return kept;
      }
      const generation = host.projectReads.begin(spaceId);
      const response = await readSpace(spaceId);
      if (response.ok) {
        const space: unknown = await response.json();
        if (!isProjectMetadata(space)) throw new Error("Invalid listed Project metadata");
        host.projectReads.answered(spaceId, generation, basis, space, Date.now());
        return space;
      }
      if (![403, 404, 409].includes(response.status))
        throw new HttpError(503, "Project access is temporarily unavailable");
      return null;
    };
    const shared = await boundedMap([...candidates], projectReadBounds.concurrency, readCandidate);
    const context = {
      principal: identity.principal,
      needle: null,
      inTrash: false,
      scope: "spaces",
    };
    const after = args.cursor
      ? await openCursor(host.env, context, args.cursor, undefined, {
          maxLength: SHORT_CURSOR_MAX_LENGTH,
        })
      : null;
    const sorted = [...owned, ...shared.filter((space) => space !== null)]
      .sort(
        (a, b) => b.updated_at.localeCompare(a.updated_at) || b.space_id.localeCompare(a.space_id),
      )
      .filter(
        (space) =>
          !after ||
          space.updated_at < after.updated_at ||
          (space.updated_at === after.updated_at && space.space_id < after.page_id),
      );
    const last = sorted[limit - 1];
    await prepareIndex();
    return json({
      spaces: await withPageCounts(host, identity.principal, sorted.slice(0, limit), timing),
      limit,
      next_cursor:
        sorted.length > limit
          ? await sealCursor(host.env, context, {
              updated_at: last.updated_at,
              page_id: last.space_id,
            })
          : null,
      principal: identity.principal,
    });
  }
  const context = {
    principal: identity.principal,
    needle: null,
    inTrash: false,
    scope: "spaces",
  };
  // Project positions are an update time and a Project ID, never a title
  // key, so their cursors keep the short bound.
  const after = args.cursor
    ? await openCursor(host.env, context, args.cursor, undefined, {
        maxLength: SHORT_CURSOR_MAX_LENGTH,
      })
    : null;
  const source = await prepareIndex();
  const scan = async (candidates: SpaceCandidateSource) => {
    const spaces = [];
    let position: SpacePosition | null = after;
    // Stale candidates are skipped; an account has at most SPACE_LIMIT.
    for (let scanned = 0; scanned < SPACE_LIMIT * 4; ) {
      const want = limit + 1 - spaces.length;
      const rows = await candidates.next(position, want);
      scanned += rows.length;
      for (const row of rows) {
        const entry = await storage.get<CatalogSpaceEntry>(`space/${row.page_id}`);
        const space = entry && ownedSummary(entry, identity.principal);
        if (space) spaces.push({ row, space });
      }
      position = rows.at(-1) ?? position;
      if (spaces.length > limit || rows.length < want) return spaces;
    }
    return spaces;
  };
  let found;
  if (source) {
    try {
      found = await timing.measure("candidates", () => scan(source));
    } catch (error) {
      if (!(error instanceof CatalogIndexUnavailable)) throw error;
      logFailure(error, "catalog-index");
      await forgetIndexBookmark(storage);
    }
  }
  found ??= await timing.measure("candidates", async () => scan(await spaceCatalogSource(storage)));
  const more = found.length > limit;
  return json({
    spaces: await withPageCounts(
      host,
      identity.principal,
      found.slice(0, limit).map(({ space }) => space),
      timing,
    ),
    limit,
    next_cursor: more
      ? await sealCursor(host.env, context, {
          updated_at: found[limit - 1].row.updated_at,
          page_id: found[limit - 1].row.page_id,
        })
      : null,
    principal: identity.principal,
  });
}
