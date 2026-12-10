import * as A from "@automerge/automerge";
import { assertDocumentLimits, assertIntentSize } from "../model/limits.ts";
import { openingTitleWarning } from "../model/title-warning.ts";
import { mermaidSyntaxWarnings, touchedEditNodeIds } from "../model/mermaid-warning.ts";
import { NONCE_ERROR_MESSAGE } from "../model/nonce.ts";
import { guardPassageEdits, PASSAGE_OPS } from "../model/passage-edits.ts";
import { rebaseEdits } from "../model/rebase-edits.ts";
import { requireSupportedSchema } from "../model/schema-features.ts";
import {
  INTERNAL_PREFIX,
  inspectOperation,
  journalTime,
  listOperationEntries,
  receiptHorizon,
  receiptKey,
  reserveOperation,
  revisionClock,
  validNonce,
} from "./operation-journal.ts";
import { documentModule } from "./document-modules.ts";
import { fencedHeads, parseRevision, revisionPlan } from "./revisions.ts";
import { hostWriter, recordWriter } from "./host-writers.ts";

export type PagesDurableObjectStorage = import("../types/pages.d.ts").PagesDurableObjectStorage;
export type PagesCompactIdentity = import("../types/pages.d.ts").PagesCompactIdentity;
export type PagesAgentAssertion = import("../types/pages.d.ts").PagesAgentAssertion;
export type OperationEntry = import("./operation-journal.ts").OperationEntry;
export type RevisionPlan = import("./revisions.ts").RevisionPlan;
type PageDoc = import("../types/pages.d.ts").PageDoc;
type RebasedEdits = import("../model/rebase-edits.ts").RebasedEdits;
export type DocumentHandle = {
  doc: () => A.Doc<Record<string, unknown>>;
  update: (
    fn: (doc: A.Doc<Record<string, unknown>>) => A.Doc<Record<string, unknown>>,
    options?: { internal?: boolean },
  ) => Promise<unknown>;
};
export type MutationEntry = OperationEntry & {
  doc?: string;
  writer?: string;
  heads?: string[];
  changes?: Uint8Array[];
  receipt?: Record<string, unknown>;
};
export type MutationArgs = {
  nonce?: unknown;
  revision?: unknown;
  conflict_scope?: unknown;
  operations?: unknown;
  [key: string]: unknown;
};

/** The document a journal entry writes. */
export const PAGE_DOC = "page";
export const COMMENTS_DOC = "comments";
export const SOURCES_DOC = "sources";
// A view's entries name its document `view:<view_id>` (document-modules.ts
// keyedDoc).

const entryDoc = (entry: MutationEntry | undefined) => entry?.doc ?? PAGE_DOC;
/** The receipt lane of the comment anchors an edit_page move rewrites. That
 * write goes to the comments document under edit_page's nonce, and a comment
 * call may carry the same nonce in the `comments` lane. */
export const REANCHOR_LANE = "reanchor";

function syncStorage(storage: PagesDurableObjectStorage): Promise<void> {
  if (typeof storage.sync !== "function") throw new TypeError("Storage does not support sync()");
  return storage.sync();
}

function reject(
  status: number,
  message: string,
  code: string,
  details?: Record<string, unknown>,
): never {
  throw Object.assign(new Error(message), {
    status,
    code,
    ...(details && { details }),
  });
}
/**
 * The journal key of a client write: the caller's nonce, scoped by the
 * host to the authenticated account and the receipt lane (`page`,
 * `comments`, `catalog`, `project`, `lifecycle`).
 */
export function operationKey(
  args: { nonce?: unknown } | null | undefined,
  identity: Partial<PagesCompactIdentity> | null | undefined,
  lane: string,
): Promise<string> {
  return receiptKey({ principal: identity?.principal, lane, nonce: args?.nonce });
}
/**
 * Refuse a write without a well-formed nonce, before any other work.
 */
export function requireNonce(args: { nonce?: unknown } | null | undefined) {
  if (!validNonce(args?.nonce)) reject(400, NONCE_ERROR_MESSAGE, "invalid_nonce");
}
/**
 * `agent` is the client's resolved `{ name?, model? }` assertion, for a write
 * that stores it. Without one the digest covers the request alone.
 */
export async function fingerprint(
  operation: string,
  args: unknown,
  identity: Partial<PagesCompactIdentity>,
  agent?: PagesAgentAssertion | null | undefined,
): Promise<string> {
  const bytes = new TextEncoder().encode(
    JSON.stringify({
      operation,
      args,
      principal: identity.principal,
      driver: identity.driver,
      ...(identity.actor?.id && { actor: identity.actor.id }),
      ...(agent && { agent }),
    }),
  );
  return [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}
/**
 * The warnings a batch's edits carry (`result.edits[i].warnings`), each with
 * the index of the edit that raised it and the id it named.
 */
function editWarnings(result: unknown): Array<Record<string, unknown>> {
  if (!result || typeof result !== "object" || !("edits" in result) || !Array.isArray(result.edits))
    return [];
  return result.edits.flatMap((edit, edit_index) => {
    const record = edit && typeof edit === "object" ? (edit as Record<string, unknown>) : null;
    const warnings = Array.isArray(record?.warnings) ? record.warnings : [];
    return warnings.map((warning) => ({
      ...(warning && typeof warning === "object" ? warning : {}),
      edit_index,
      node_id: record?.node_id ?? (Array.isArray(record?.nodes) ? record.nodes[0] : undefined),
    }));
  });
}
/**
 * The stale_revision refusal for `heads` that aren't exactly `doc`'s heads,
 * or undefined when they are. It carries the live heads in
 * `details.current_heads`; the host names them as a revision handle before
 * the caller sees them. Throws invalid_revision for heads no read gave.
 */
function staleRevision(doc: A.Doc<unknown>, heads: unknown): Error | undefined {
  if (
    !Array.isArray(heads) ||
    !heads.length ||
    heads.some((head) => typeof head !== "string" || !/^[a-f0-9]{64}$/.test(head))
  )
    reject(400, "A revision from read_page is required", "invalid_revision");
  const current = A.getHeads(doc).sort();
  if (
    heads.length === current.length &&
    [...heads].sort().every((head, index) => head === current[index])
  )
    return undefined;
  return Object.assign(
    new Error(
      "Page changed since this revision, so the edit was not applied. The refusal carries current_revision: resend at it with a new nonce only if the edit doesn't depend on content that may have changed; otherwise read what you're replacing first",
    ),
    { status: 409, code: "stale_revision", details: { current_heads: current } },
  );
}
/**
 * Refuse unless `heads` are exactly `doc`'s heads (stale_revision).
 */
export function requireHeads(doc: A.Doc<unknown>, heads: unknown) {
  const stale = staleRevision(doc, heads);
  if (stale) throw stale;
}
/**
 * conflict_scope as a new edit names it, or undefined for one that names
 * none.
 */
function conflictScope(args: MutationArgs): "page" | "target" | undefined {
  const scope = args.conflict_scope;
  if (scope === undefined || scope === "page" || scope === "target") return scope;
  throw Object.assign(Error("conflict_scope must be page or target"), {
    status: 400,
    code: "invalid_edit_selector",
    editReason: "field_invalid",
  });
}
/**
 * Check a new Page edit, which read `baseHeads`, against `doc`, the Page as
 * it is now. Returns the batch for an edit that applies by what it depends
 * on, and null for one that applies because it read `doc`'s own revision.
 *
 * - "target" proves each passage unchanged since the base revision
 *   (guardPassageEdits), whether or not the Page moved.
 * - "page" refuses every other revision (stale_revision).
 * - With no scope, the current revision is admitted as "page" admits it, so
 *   a batch whose later operation matches text an earlier one wrote applies.
 *   A revision the Page has moved past is admitted when every operation is a
 *   passage operation whose passage is unchanged or an insert whose anchor
 *   still stands (rebaseEdits). A changed passage or anchor refuses
 *   edit_conflict, and any other batch stale_revision.
 */
function admitPageEdit(
  doc: A.Doc<unknown>,
  baseHeads: unknown,
  scope: "page" | "target" | undefined,
  operations: unknown,
): RebasedEdits | null {
  const page = doc as A.Doc<PageDoc>;
  if (scope === "target") return guardPassageEdits(page, baseHeads, operations);
  const stale = staleRevision(doc, baseHeads);
  if (!stale) return null;
  const rebased = scope === undefined ? rebaseEdits(page, baseHeads, operations) : null;
  if (!rebased) throw stale;
  return rebased;
}
/**
 * edit_page's base revision: always required.
 */
const requiredRevision = (args: MutationArgs): unknown => {
  if (args.revision === undefined)
    reject(400, "revision from read_page is required", "invalid_revision");
  return args.revision;
};

/**
 * Journal the exact CRDT edit, then apply it through the host's queue. An
 * exact retry returns the journaled receipt and never repeats the edit.
 *
 * The entry moves absent → pending → applied → completed. The pending entry
 * holds the change bytes and the revision handles its receipt reports, all
 * in one multi-key put; a restart replays it (recoverDocumentMutations).
 *
 * `doc` names the document `handle` holds (PAGE_DOC, COMMENTS_DOC,
 * SOURCES_DOC or a view's `view:<view_id>`); the
 * entry records it, so startup recovery replays each entry into its own
 * document, and its receipt names the after-revision in the revision field
 * of the document's type module: `revision` (Page), `comment_revision`
 * (comments) or `sources_revision` (sources), or none for a view. `lane` scopes the nonce (defaults to
 * `doc`). `baseRevision(args)` returns the Page revision handle the intent
 * depends on, or undefined for one that depends on none; edit_page requires
 * one. A named revision is fenced by the journal's horizon (fencedHeads),
 * then checked by `args.conflict_scope` (admitPageEdit): `guard(args,
 * baseHeads)` replaces that check for
 * a guarded intent (comments use model/comment-guard.ts). `receiptFields
 * (plan)` adds fields to a new intent's receipt, computed after the guard
 * and minting through `plan`; they're journaled, so an exact retry returns
 * them unchanged. `onHeads(heads)` receives the document heads the receipt
 * describes. `pageHeads()` returns the live Page heads a revision refusal
 * names; it defaults to `handle`'s heads when `handle` holds the Page.
 *
 * A caller's mutation records its writer (worker/host-writers.ts): the
 * account and its client's agent labels, `writerAgent` when given and
 * `agent` otherwise. `agent` joins the fingerprint (comments and sources
 * store it); `writerAgent` doesn't, so a Page edit's fingerprint is the
 * request alone. The change's `author` names the writer's record, and a new
 * record goes in the same put as the pending entry that holds the change
 * bytes. A retry replays those bytes, so it keeps its first attempt's
 * writer. An edit that changes nothing, and an `internal` mutation, record
 * no writer.
 */
export async function documentMutation({
  storage,
  handle,
  operation,
  args,
  identity,
  prepare,
  apply,
  flush,
  hostActorPrefix,
  // The host's own migration: its key is in the reserved internal key space,
  // with its own journal capacity (operation-journal.ts).
  internal = false,
  doc = PAGE_DOC,
  lane = doc,
  pageId = handle.doc().page_id,
  baseRevision = requiredRevision,
  guard,
  receiptFields,
  onHeads,
  pageHeads = () => (doc === PAGE_DOC ? A.getHeads(handle.doc()) : undefined),
  agent,
  writerAgent = agent,
  // The document whose schema stamp gates writes to `doc`, for a document
  // the Page's stamp gates (plain-sync.ts #gate). A pending intent replays
  // only while this build supports that stamp.
  schemaDoc,
}: {
  storage: PagesDurableObjectStorage;
  handle: DocumentHandle;
  operation: string;
  args: MutationArgs;
  identity: Partial<PagesCompactIdentity>;
  prepare?: () => Promise<void> | void;
  apply: (doc: Record<string, unknown>, args: MutationArgs) => unknown;
  flush: () => Promise<void>;
  hostActorPrefix?: string;
  internal?: boolean;
  doc?: string;
  lane?: string;
  pageId?: unknown;
  baseRevision?: (args: MutationArgs) => unknown;
  guard?: (args: MutationArgs, baseHeads: string[] | undefined) => MutationArgs | null | undefined;
  receiptFields?: (
    plan: RevisionPlan,
  ) => Promise<Record<string, unknown>> | Record<string, unknown>;
  onHeads?: (heads: string[] | undefined) => void;
  pageHeads?: () => string[] | undefined;
  agent?: PagesAgentAssertion | null;
  writerAgent?: PagesAgentAssertion | null;
  schemaDoc?: () => A.Doc<unknown>;
}): Promise<Record<string, unknown> | undefined> {
  requireNonce(args);
  const key = internal
    ? `${INTERNAL_PREFIX}${args.nonce}`
    : await operationKey(args, identity, lane);
  const digest = await fingerprint(operation, args, identity, agent);
  const inspected = await inspectOperation(storage, { key, digest });
  const module = documentModule(doc);
  if (!module) throw new TypeError(`Unknown journal document ${doc}`);

  let entry: MutationEntry | undefined = inspected.entry as MutationEntry | undefined;
  if (entry && entryDoc(entry) !== doc)
    throw new Error("A journal entry names another document than its lane");
  let recorded = false;
  if (!entry) {
    // A new intent never edits a Page stamped with a schema feature this build
    // can't express. A recorded receipt still replays.
    requireSupportedSchema(handle.doc());
    const writer =
      hostActorPrefix && !internal && identity?.principal
        ? await recordWriter(storage, hostWriter(identity, writerAgent))
        : undefined;
    // Check external prerequisites only for new intents. A retry must replay
    // its original bytes/receipt even if an external service is unavailable.
    const scope = conflictScope(args);
    if (
      scope === "target" &&
      (!Array.isArray(args.operations) ||
        !args.operations.length ||
        !args.operations.every(
          (item) => item && typeof item === "object" && PASSAGE_OPS.has(item.op),
        ))
    )
      throw Object.assign(
        Error(
          "Target conflict scope is available only for replace_match, format_match and set_node batches",
        ),
        {
          status: 400,
          code: "invalid_edit_selector",
          editReason: "target_scope_ops",
        },
      );
    const base = baseRevision(args);
    if (base !== undefined) parseRevision(base, PAGE_DOC);
    // A write against a revision the journal may have forgotten receipts
    // for is refused before any other check (operation-journal.ts). The
    // refusal names the live heads so the caller gets the current revision.
    const baseHeads =
      base === undefined
        ? undefined
        : await fencedHeads(storage, PAGE_DOC, base, (await revisionClock(storage)).horizon).catch(
            (error) => {
              const current_heads =
                error &&
                typeof error === "object" &&
                "code" in error &&
                error.code === "resync_required"
                  ? pageHeads()
                  : undefined;
              if (current_heads) (error as Record<string, unknown>).details = { current_heads };
              throw error;
            },
          );
    // A guarded intent (a comment, a source or view write) checks its own
    // preconditions in place of the Page revision: only a passage comment
    // depends on text the caller read.
    const ownGuard = scope === "target" ? undefined : guard;
    if (prepare) {
      if (ownGuard) ownGuard(args, baseHeads);
      else admitPageEdit(handle.doc(), baseHeads, scope, args.operations);
      await prepare();
    }
    const before = handle.doc();
    // Browser edits can land while prepare awaits; check the base again.
    requireSupportedSchema(before);
    const guarded = ownGuard ? null : admitPageEdit(before, baseHeads, scope, args.operations);
    const guardedArgs = ownGuard ? ownGuard(args, baseHeads) : null;
    const effectiveArgs = guarded
      ? { ...args, operations: guarded.operations }
      : (guardedArgs ?? args);

    let result: unknown;

    let after: A.Doc<Record<string, unknown>> | undefined;
    // Each host mutation has a fresh actor so concurrent producers can build
    // candidates from the same heads without reusing an (actor, seq). SyncHost
    // refuses host-prefixed actors from browsers, without a per-edit claim.
    const actor =
      hostActorPrefix &&
      hostActorPrefix +
        Array.from(crypto.getRandomValues(new Uint8Array(8)), (byte) =>
          byte.toString(16).padStart(2, "0"),
        ).join("");
    // A caller's change carries its writer id as its Automerge `author`,
    // believed because the actor is the host's (worker/host-writers.ts).
    // Automerge's setAuthor mints a fresh random actor, so the author is set
    // first and the host actor is set by the clone after it, which keeps the
    // author.
    const authored =
      actor && writer ? A.clone(before, { author: writer.id } as Record<string, unknown>) : null;

    let candidate: A.Doc<Record<string, unknown>>;
    try {
      candidate = A.clone(authored ?? before, actor ? { actor } : undefined);
    } finally {
      if (authored) A.free(authored);
    }
    // No await between the head guard and immutable edit construction.
    try {
      after = A.change(candidate, (draft) => {
        result = apply(draft, effectiveArgs);
      });
      assertDocumentLimits(after);
      // Warnings describe this exact result, including on retries after later edits.
      // Capture them before the journal budget/barrier, never from the live handle.
      // Per-edit warnings (a replace_match that dropped partial marks) also
      // appear here, naming their edit, so a caller reads one list.
      const warnings =
        operation === "edit_page"
          ? [
              openingTitleWarning(after),
              ...editWarnings(result),
              ...mermaidSyntaxWarnings(after, touchedEditNodeIds(result)),
            ].filter(Boolean)
          : [];
      const heads = A.getHeads(after);
      const changes = A.getChanges(before, after);
      // An edit that changes nothing names no writer, so it stores none.
      const named = changes.length ? writer : undefined;
      entry = {
        fingerprint: digest,
        pending: true,
        ...(doc !== PAGE_DOC && { doc }),
        ...(named && { writer: named.id }),
        heads,
        changes,
        receipt: { page_id: pageId, result: result ?? null },
      };
      assertIntentSize(key, changes, {
        fingerprint: entry.fingerprint,
        pending: entry.pending,
        heads,
        receipt: entry.receipt,
      });
      // Persist the captured dependency base before the journal can survive a
      // crash.
      await flush();
      entry = await reserveOperation(storage, { key, entry });
      // The receipt's handles are minted at the entry's journal time and
      // written in the same put as the pending entry.
      // The observed revision comes first: it precedes the result. When the
      // Page didn't move, it is the base revision itself.
      const recordedAt = entry.recordedAt ?? (await journalTime(storage));
      const plan = revisionPlan(storage, recordedAt, await receiptHorizon(storage, recordedAt));
      const observed =
        guarded && (guarded.rebased ? await plan.handle(PAGE_DOC, guarded.current_heads) : base);
      entry.receipt = {
        page_id: pageId,
        // A document the agent edge names by its own revision (a view) gets
        // no handle; its receiptFields carry that revision.
        ...(module.revisionField && { [module.revisionField]: await plan.handle(doc, heads) }),
        result: result ?? null,
        ...(guarded && {
          concurrency: {
            rebased: guarded.rebased,
            base_revision: base,
            observed_revision: observed,
          },
        }),
        ...(warnings.length ? { warnings } : {}),
        ...(receiptFields && (await receiptFields(plan))),
      };
      await storage.put({ [key]: entry, ...plan.writes, ...named?.writes });
      await syncStorage(storage);
      await plan.settle();
      recorded = true;
    } finally {
      A.free(after ?? candidate);
    }
  }
  if (entry.pending) {
    // The gate would refuse the replay; it stays pending for a build that
    // supports the stamp, and the caller gets the schema refusal.
    if (schemaDoc) requireSupportedSchema(schemaDoc());
    // Also retries an ambiguous intent put from the admission cache. Do not
    // replace these bytes with a newly authored edit if storage.get was empty.
    if (!recorded) {
      await storage.put(key, entry);
      await syncStorage(storage);
    }
    const entryChanges = entry.changes ?? [];
    await handle.update((current) => A.applyChanges(current, entryChanges)[0], { internal });
    if (!entry.heads || !A.hasHeads(handle.doc(), entry.heads))
      throw new Error("Recorded edit dependencies are unavailable");
    await flush();
    entry = { ...entry, pending: false };
    delete entry.changes;
    await storage.put(key, entry);
    await syncStorage(storage);
  } else {
    // A prior attempt may have written the receipt before its barrier failed.
    await syncStorage(storage);
  }
  onHeads?.(entry.heads);
  return entry.receipt;
}

/**
 * Replay every pending entry for document `doc` into `handle`.
 */
export async function recoverDocumentMutations(
  storage: PagesDurableObjectStorage,
  handle: DocumentHandle,
  flush: () => Promise<void>,
  doc: string = PAGE_DOC,
): Promise<void> {
  const pending = [...(await listOperationEntries(storage))]
    .map(([key, value]) => [key, value] as [string, MutationEntry])
    .filter(
      ([, entry]) => entry.pending && Array.isArray(entry.changes) && entryDoc(entry) === doc,
    );
  if (!pending.length) return;
  // Journal order is not causal order. Validate the entire dependency closure
  // on a disposable clone before exposing any pending edit in the live handle.
  const changes = pending.flatMap(([, entry]) => entry.changes ?? []);
  const base = handle.doc();
  const candidate = A.applyChanges(A.clone(base), changes)[0];
  try {
    if (pending.some(([, entry]) => !entry.heads || !A.hasHeads(candidate, entry.heads)))
      throw new Error("Recorded edit dependencies are unavailable");
    // Apply the validated closure in causal order, preserving the capability
    // of each journal entry rather than exempting a mixed recovery batch.
    const internalHashes = new Set(
      pending
        .filter(([key]) => key.startsWith(INTERNAL_PREFIX))
        .flatMap(([, entry]) => (entry.changes ?? []).map((bytes) => A.decodeChange(bytes).hash)),
    );
    for (const bytes of A.getChanges(base, candidate))
      await handle.update((current) => A.applyChanges(current, [bytes])[0], {
        internal: internalHashes.has(A.decodeChange(bytes).hash),
      });
  } finally {
    A.free(candidate);
  }
  await flush();
  for (const [key, entry] of pending) {
    const completed = { ...entry, pending: false };
    delete completed.changes;
    await storage.put(key, completed);
  }
  await syncStorage(storage);
}
