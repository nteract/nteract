// @ts-check
import * as A from "@automerge/automerge";
import { assertDocumentLimits, assertIntentSize } from "../model/limits.mjs";
import { openingTitleWarning } from "../model/title-warning.mjs";
import { guardPassageEdits, PASSAGE_OPS } from "../model/passage-edits.mjs";
import { requireSupportedSchema } from "../model/schema-features.mjs";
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
} from "./operation-journal.mjs";
import { documentModule } from "./document-modules.mjs";
import { fencedHeads, parseRevision, revisionPlan } from "./revisions.mjs";
import { hostWriter, recordWriter } from "./host-writers.mjs";

/**
 * @typedef {import("../types/pages.d.ts").PagesDurableObjectStorage} PagesDurableObjectStorage
 * @typedef {import("../types/pages.d.ts").PagesCompactIdentity} PagesCompactIdentity
 * @typedef {import("../types/pages.d.ts").PagesAgentAssertion} PagesAgentAssertion
 * @typedef {import("./operation-journal.mjs").OperationEntry} OperationEntry
 * @typedef {import("./revisions.mjs").RevisionPlan} RevisionPlan
 * @typedef {{
 *   doc: () => A.Doc<Record<string, unknown>>;
 *   update: (
 *     fn: (doc: A.Doc<Record<string, unknown>>) => A.Doc<Record<string, unknown>>,
 *     options?: { internal?: boolean },
 *   ) => Promise<unknown>;
 * }} DocumentHandle
 * @typedef {OperationEntry & {
 *   doc?: string;
 *   writer?: string;
 *   heads?: string[];
 *   changes?: Uint8Array[];
 *   receipt?: Record<string, unknown>;
 * }} MutationEntry
 * @typedef {{
 *   nonce?: unknown;
 *   revision?: unknown;
 *   conflict_scope?: unknown;
 *   operations?: unknown;
 *   [key: string]: unknown;
 * }} MutationArgs
 */

/** The document a journal entry writes. */
export const PAGE_DOC = "page";
export const COMMENTS_DOC = "comments";
export const SOURCES_DOC = "sources";
// A view's entries name its document `view:<view_id>` (document-modules.mjs
// keyedDoc).
/** @param {MutationEntry | undefined} entry */
const entryDoc = (entry) => entry?.doc ?? PAGE_DOC;
/** The receipt lane of the comment anchors an edit_page move rewrites. That
 * write goes to the comments document under edit_page's nonce, and a comment
 * call may carry the same nonce in the `comments` lane. */
export const REANCHOR_LANE = "reanchor";

/**
 * @param {PagesDurableObjectStorage} storage
 * @returns {Promise<void>}
 */
function syncStorage(storage) {
  if (typeof storage.sync !== "function") throw new TypeError("Storage does not support sync()");
  return storage.sync();
}

/**
 * @param {number} status
 * @param {string} message
 * @param {string} code
 * @param {Record<string, unknown>} [details]
 * @returns {never}
 */
function reject(status, message, code, details) {
  throw Object.assign(new Error(message), {
    status,
    code,
    ...(details && { details }),
  });
}
/** The journal key of a client write: the caller's nonce, scoped by the
 * host to the authenticated account and the receipt lane (`page`,
 * `comments`, `catalog`, `project`, `lifecycle`).
 * @param {{ nonce?: unknown } | null | undefined} args
 * @param {Partial<PagesCompactIdentity> | null | undefined} identity
 * @param {string} lane
 * @returns {Promise<string>}
 */
export function operationKey(args, identity, lane) {
  return receiptKey({ principal: identity?.principal, lane, nonce: args?.nonce });
}
/** Refuse a write without a well-formed nonce, before any other work.
 * @param {{ nonce?: unknown } | null | undefined} args
 */
export function requireNonce(args) {
  if (!validNonce(args?.nonce))
    reject(
      400,
      "nonce must be 6–64 letters, digits, underscores or hyphens, new for each request",
      "invalid_nonce",
    );
}
/** `agent` is the client's resolved `{ name?, model? }` assertion, for a write
 * that stores it. Without one the digest covers the request alone.
 * @param {string} operation
 * @param {unknown} args
 * @param {Partial<PagesCompactIdentity>} identity
 * @param {PagesAgentAssertion | null | undefined} [agent]
 * @returns {Promise<string>}
 */
export async function fingerprint(operation, args, identity, agent) {
  const bytes = new TextEncoder().encode(
    JSON.stringify({
      operation,
      args,
      principal: identity.principal,
      driver: identity.driver,
      ...(agent && { agent }),
    }),
  );
  return [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}
/** The warnings a batch's edits carry (`result.edits[i].warnings`), each with
 * the index of the edit that raised it and the id it named.
 * @param {unknown} result
 * @returns {Array<Record<string, unknown>>}
 */
function editWarnings(result) {
  if (!result || typeof result !== "object" || !("edits" in result) || !Array.isArray(result.edits))
    return [];
  return result.edits.flatMap((edit, edit_index) => {
    const record =
      edit && typeof edit === "object" ? /** @type {Record<string, unknown>} */ (edit) : null;
    const warnings = Array.isArray(record?.warnings) ? record.warnings : [];
    return warnings.map((warning) => ({
      ...(warning && typeof warning === "object" ? warning : {}),
      edit_index,
      node_id: record?.node_id ?? record?.block,
    }));
  });
}
/** Refuse unless `heads` are exactly `doc`'s heads. The refusal carries the
 * live heads in `details.current_heads`; the host names them as a revision
 * handle before the caller sees them.
 * @param {A.Doc<unknown>} doc
 * @param {unknown} heads
 */
export function requireHeads(doc, heads) {
  if (
    !Array.isArray(heads) ||
    !heads.length ||
    heads.some((head) => typeof head !== "string" || !/^[a-f0-9]{64}$/.test(head))
  )
    reject(400, "A revision from read_page is required", "invalid_revision");
  const current = A.getHeads(doc).sort();
  if (
    heads.length !== current.length ||
    [...heads].sort().some((head, index) => head !== current[index])
  )
    reject(
      409,
      "Page changed since this revision, so the edit was not applied. The refusal carries current_revision: resend at it with a new nonce only if the edit doesn't depend on content that may have changed; otherwise read what you're replacing first",
      "stale_revision",
      {
        current_heads: current,
      },
    );
}
/** edit_page's base revision: always required.
 * @param {MutationArgs} args
 * @returns {unknown}
 */
const requiredRevision = (args) => {
  if (args.revision === undefined)
    reject(400, "revision from read_page is required", "invalid_revision");
  return args.revision;
};

/** Journal the exact CRDT edit, then apply it through the host's queue. An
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
 * then checked: `guard(args, baseHeads)` replaces the exact-heads check for
 * a guarded intent (comments use model/comment-guard.mjs). `receiptFields
 * (plan)` adds fields to a new intent's receipt, computed after the guard
 * and minting through `plan`; they're journaled, so an exact retry returns
 * them unchanged. `onHeads(heads)` receives the document heads the receipt
 * describes. `pageHeads()` returns the live Page heads a revision refusal
 * names; it defaults to `handle`'s heads when `handle` holds the Page.
 *
 * A caller's mutation records its writer (worker/host-writers.mjs): the
 * account and its client's agent labels, `writerAgent` when given and
 * `agent` otherwise. `agent` joins the fingerprint (comments and sources
 * store it); `writerAgent` doesn't, so a Page edit's fingerprint is the
 * request alone. The change's `author` names the writer's record, and a new
 * record goes in the same put as the pending entry that holds the change
 * bytes. A retry replays those bytes, so it keeps its first attempt's
 * writer. An edit that changes nothing, and an `internal` mutation, record
 * no writer.
 * @param {{
 *   storage: PagesDurableObjectStorage;
 *   handle: DocumentHandle;
 *   operation: string;
 *   args: MutationArgs;
 *   identity: Partial<PagesCompactIdentity>;
 *   prepare?: () => Promise<void> | void;
 *   apply: (doc: Record<string, unknown>, args: MutationArgs) => unknown;
 *   flush: () => Promise<void>;
 *   hostActorPrefix?: string;
 *   internal?: boolean;
 *   doc?: string;
 *   lane?: string;
 *   pageId?: unknown;
 *   baseRevision?: (args: MutationArgs) => unknown;
 *   guard?: (args: MutationArgs, baseHeads: string[] | undefined) => MutationArgs | null | undefined;
 *   receiptFields?: (plan: RevisionPlan) => Promise<Record<string, unknown>> | Record<string, unknown>;
 *   onHeads?: (heads: string[] | undefined) => void;
 *   pageHeads?: () => string[] | undefined;
 *   agent?: PagesAgentAssertion | null;
 *   writerAgent?: PagesAgentAssertion | null;
 *   schemaDoc?: () => A.Doc<unknown>;
 * }} options
 * @returns {Promise<Record<string, unknown> | undefined>}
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
  // with its own journal capacity (operation-journal.mjs).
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
  // the Page's stamp gates (plain-sync.mjs #gate). A pending intent replays
  // only while this build supports that stamp.
  schemaDoc,
}) {
  requireNonce(args);
  const key = internal
    ? `${INTERNAL_PREFIX}${args.nonce}`
    : await operationKey(args, identity, lane);
  const digest = await fingerprint(operation, args, identity, agent);
  const inspected = await inspectOperation(storage, { key, digest });
  const module = documentModule(doc);
  if (!module) throw new TypeError(`Unknown journal document ${doc}`);
  /** @type {MutationEntry | undefined} */
  let entry = /** @type {MutationEntry | undefined} */ (inspected.entry);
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
    const targetScope = args.conflict_scope === "target";
    if (
      args.conflict_scope !== undefined &&
      (typeof args.conflict_scope !== "string" || !["page", "target"].includes(args.conflict_scope))
    )
      throw Object.assign(Error("conflict_scope must be page or target"), {
        status: 400,
        code: "invalid_edit_selector",
        editReason: "field_invalid",
      });
    if (
      targetScope &&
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
    // for is refused before any other check (operation-journal.mjs). The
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
              if (current_heads)
                /** @type {Record<string, unknown>} */ (error).details = { current_heads };
              throw error;
            },
          );
    if (prepare) {
      if (targetScope) {
        const currentDoc = /** @type {A.Doc<import("../types/pages.d.ts").PageDoc>} */ (
          /** @type {unknown} */ (handle.doc())
        );
        guardPassageEdits(currentDoc, baseHeads, args.operations);
      } else if (guard) guard(args, baseHeads);
      else requireHeads(handle.doc(), baseHeads);
      await prepare();
    }
    const before = handle.doc();
    // Browser edits can land while prepare awaits; check the exact base again.
    requireSupportedSchema(before);
    const beforePageDoc = /** @type {A.Doc<import("../types/pages.d.ts").PageDoc>} */ (
      /** @type {unknown} */ (before)
    );
    const guarded = targetScope
      ? guardPassageEdits(beforePageDoc, baseHeads, args.operations)
      : null;
    // A guarded intent (a comment) checks its own preconditions: only a
    // passage comment depends on text the caller read.
    const guardedArgs = !targetScope && guard ? guard(args, baseHeads) : null;
    if (!targetScope && !guard) requireHeads(before, baseHeads);
    const effectiveArgs = guarded
      ? { ...args, operations: guarded.operations }
      : (guardedArgs ?? args);
    /** @type {unknown} */
    let result;
    /** @type {A.Doc<Record<string, unknown>> | undefined} */
    let after;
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
    // believed because the actor is the host's (worker/host-writers.mjs).
    // Automerge's setAuthor mints a fresh random actor, so the author is set
    // first and the host actor is set by the clone after it, which keeps the
    // author.
    const authored =
      actor && writer
        ? A.clone(before, /** @type {Record<string, unknown>} */ ({ author: writer.id }))
        : null;
    /** @type {A.Doc<Record<string, unknown>>} */
    let candidate;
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
          ? [openingTitleWarning(after), ...editWarnings(result)].filter(Boolean)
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

/** Replay every pending entry for document `doc` into `handle`.
 * @param {PagesDurableObjectStorage} storage
 * @param {DocumentHandle} handle
 * @param {() => Promise<void>} flush
 * @param {string} [doc]
 * @returns {Promise<void>}
 */
export async function recoverDocumentMutations(storage, handle, flush, doc = PAGE_DOC) {
  const pending = [...(await listOperationEntries(storage))]
    .map(([key, value]) => /** @type {[string, MutationEntry]} */ ([key, value]))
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
