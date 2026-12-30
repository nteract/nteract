import * as A from "@automerge/automerge/slim";
import { PLAIN_FORMAT, isEditorForm, validateCommentSpans } from "./comment-content.ts";
import { historicalText } from "./richtext-format.ts";
import {
  COMMENT_AGENT_FEATURE,
  COMMENT_CELLS_FEATURE,
  COMMENT_QUOTE_FEATURE,
  COMMENT_QUOTE_LENGTH,
  MESSAGE_EDITABLE,
  MESSAGE_FIELDS,
  THREAD_FIELDS,
  THREAD_STATUSES,
} from "./comments-doc.ts";
import { COMMENTING_ROLES, commentDecision } from "./comment-rules.ts";
import { BUILD_FEATURES, documentFeatures, schemaStampRefusal } from "./schema-features.ts";
import { normalizeAgentAssertions } from "../shared/client-provenance.ts";

export type CommentsDoc = import("./comments-doc.ts").CommentsDoc;
export type CommentThread = import("./comments-doc.ts").CommentThread;
export type CommentMessage = import("./comments-doc.ts").CommentMessage;
export type AuthoredEntity = import("./comment-rules.ts").AuthoredEntity;
export type AutomergeOp = A.DecodedChange["ops"][number];
export type RejectionCode = (typeof REJECTION)[keyof typeof REJECTION];
export type AdmissionPlan = {
  newThreads: Set<string>;
  deletedThreads: Set<string>;
  newMessages: EntitySet;
  editedMessages: EntitySet;
  contentWrites: EntitySet;
  /** Change hashes in `fresh` that touched content (`richText`/`bodyFormat`) per message. */
  contentWriteChanges: Map<string, Map<string, Set<string>>>;
  status: Set<string>;
  anchors: Set<string>;
  schema: boolean;
};
export type AdmissionContext = {
  principal: string;
  role: string;
  features: readonly string[];
  admitted: A.Doc<unknown>;
  currentHash: string;
  changeDeps: ReadonlyMap<string, readonly string[]>;
  read: (container: unknown, key: string) => unknown;
  thread: (threadId: string) => unknown;
  plan: AdmissionPlan;
};
export type AdmissionStats = {
  changes: number;
  ops: number;
  pathLookups: number;
  entityReads: number;
};

/** Per-author admission for a comments document (shape in comments-doc.ts).
 *
 * `admitCommentChanges(admitted, changes, principal, { role })` decides
 * whether one incoming batch of Automerge changes is acceptable from one
 * authenticated principal holding one Page role. The caller has already
 * granted that principal the `comment` capability and attributes every new
 * change in the batch to it. The record signer is the attribution source:
 * Automerge actor IDs are not authenticated. What each role may do is
 * comment-rules.ts's table; this module maps every operation onto it.
 *
 * `admitted` is the admission document: every change accepted before this
 * batch, and nothing else. The caller runs each check inside its serialized
 * storage write, after every earlier batch has been decided, never in a
 * preparation step that can run ahead of the queue. On acceptance it persists
 * the batch, then adopts `next` as the admission document and frees the old
 * one. If persistence fails, it frees `next` and rebuilds the admission
 * document from what storage holds before deciding another batch: an
 * ambiguous failure may have landed, and two batches checked against one
 * stale document could both create the same absent ID.
 *
 * The batch is applied to a clone (Automerge's fork) of `admitted`. Every
 * operation in every new change is checked against the path it writes,
 * resolved with `objInfo` on the clone. An object that is no longer visible
 * (a deleted thread) resolves at that change's own heads, so a latent write is
 * checked where its author put it. Then each entity the batch created or
 * touched is validated in the merged state. A write that lands only in an
 * object nobody can see, such as a reply racing its thread's deletion, has no
 * visible effect and is admitted.
 *
 * Cost per batch: constant in document size per operation (one cached
 * `objInfo` lookup and at most one pre-batch read), plus one bounded
 * validation per touched entity (and, only when an edited message fails span
 * validation, one historical `A.view` per maximal content-writing head of that
 * message to distinguish a concurrent merge conflict from an invalid edit).
 * `A.clone` and `applyChanges` are linear in document size; adopting `next`
 * keeps that to one clone per batch.
 *
 * One rejected change rejects the batch. `admitted` is never modified.
 */

export const REJECTION = Object.freeze({
  INVALID_PRINCIPAL: "invalid_principal",
  MALFORMED_CHANGE: "malformed_change",
  MISSING_DEPENDENCIES: "missing_dependencies",
  ACTOR_CLAIMED: "actor_claimed",
  UNRESOLVED_OBJECT: "unresolved_object",
  UNKNOWN_PATH: "unknown_path",
  IMMUTABLE_FIELD: "immutable_field",
  THREAD_REPLACE: "thread_replace",
  NOT_ALLOWED: "not_allowed",
  MESSAGE_DELETE: "message_delete",
  MESSAGE_REPLACE: "message_replace",
  INVALID_CREATE: "invalid_create",
  CONFLICTING_CREATE: "conflicting_create",
  AUTHOR_MISMATCH: "author_mismatch",
  NOT_THREAD_AUTHOR: "not_thread_author",
  NOT_MESSAGE_AUTHOR: "not_message_author",
  INVALID_VALUE: "invalid_value",
  INVALID_ID: "invalid_id",
  UNSUPPORTED_FEATURE: "unsupported_feature",
  // An honest edit to an existing message whose own spans are valid, but whose
  // concurrent merge with another edit leaves the body empty or over the
  // length cap. Refused without blocking its author (sync/comments.ts BLOCKING).
  MERGE_CONFLICT: "merge_conflict",
  // Spans out of the editor's form, as an earlier build wrote them. A stale
  // tab isn't an attack, so this refusal never blocks the key
  // (sync/comments.ts BLOCKING); the tab must reload (viewer protocol 3).
  OUTDATED_FORM: "outdated_form",
});

const MAX_ID_LENGTH = 128;
/** Message fields whose write changes its content, so admission checks the
 * span form again. */
const CONTENT_FIELDS = Object.freeze(["richText", "bodyFormat"]);
const MAX_FIELD_LENGTH = 512;

class Rejection extends Error {
  declare code: string;
  declare details: Record<string, unknown>;

  constructor(code: string, message: string, details: Record<string, unknown> = {}) {
    super(message);

    this.code = code;

    this.details = details;
  }
}

function reject(code: string, message: string, details?: Record<string, unknown>): never {
  throw new Rejection(code, message, details);
}

/**
 * Strings may be immutable or collaborative text; both read as strings.
 */
function scalar(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  if (A.isImmutableString(value)) return String(value);
  return undefined;
}

const isMap = (value: unknown): value is Record<string, unknown> =>
  value !== null &&
  typeof value === "object" &&
  !Array.isArray(value) &&
  !A.isImmutableString(value) &&
  !(value instanceof Date) &&
  !(value instanceof Uint8Array);

const own = (object: unknown, key: string): boolean => isMap(object) && Object.hasOwn(object, key);
/** Thread and message IDs: the writers' UUIDs, or any short base64url-style
 * key. No separators or control characters, so an ID never reads as two.
 * Every ID is checked before it is used as a lookup key. */
const ID_PATTERN = new RegExp(`^[A-Za-z0-9_-]{1,${MAX_ID_LENGTH}}$`);

const safeId = (id: unknown): id is string => typeof id === "string" && ID_PATTERN.test(id);

const boundedString = (value: unknown, max: number = MAX_FIELD_LENGTH): boolean => {
  const text = scalar(value);
  return text !== undefined && text.length > 0 && text.length <= max;
};

const timestamp = (value: unknown): boolean => {
  const text = scalar(value);
  return boundedString(value, 64) && text !== undefined && !Number.isNaN(Date.parse(text));
};

/**
 * Every value currently stored at `key`, including conflict losers.
 */
function conflictValues(object: Record<string, unknown>, key: string): unknown[] {
  const conflicts = A.getConflicts(object, key);
  if (conflicts) return Object.values(conflicts);
  return own(object, key) ? [object[key]] : [];
}

function validateAnchor(anchor: unknown, features: readonly string[]): boolean {
  const endpoint = (value: unknown) =>
    isMap(value) &&
    Object.keys(value).every((k) =>
      ["blockId", "textObjectId", "relativePositionBase64"].includes(k),
    ) &&
    boundedString(value.blockId) &&
    boundedString(value.textObjectId) &&
    boundedString(value.relativePositionBase64);
  if (!isMap(anchor)) return false;
  const kind = scalar(anchor.kind);
  if (kind === "block")
    return (
      Object.keys(anchor).every((k) => ["kind", "blockId"].includes(k)) &&
      boundedString(anchor.blockId)
    );
  if (kind === "selection")
    return (
      Object.keys(anchor).every((k) => ["kind", "anchor", "head", "quote", "cells"].includes(k)) &&
      (!own(anchor, "cells") ||
        (features.includes(COMMENT_CELLS_FEATURE) && anchor.cells === true)) &&
      (!own(anchor, "quote") ||
        (features.includes(COMMENT_QUOTE_FEATURE) &&
          boundedString(anchor.quote, COMMENT_QUOTE_LENGTH))) &&
      endpoint(anchor.anchor) &&
      endpoint(anchor.head)
    );
  return false;
}

/**
 * `author.agent` is `{ name?, model?, icon? }` in the bounds of the request
 * assertions it came from, with no other key and no untrimmed text.
 */
function validateAgent(agent: unknown, where: Record<string, unknown>): void {
  function invalid(): never {
    return reject(
      REJECTION.INVALID_VALUE,
      "author.agent must be { name?, model?, icon? } within bounds",
      where,
    );
  }
  if (!isMap(agent)) invalid();
  const keys = Object.keys(agent);
  if (!keys.length || keys.some((k) => !["name", "model", "icon"].includes(k))) invalid();

  const plain: Record<string, string> = {};
  for (const key of keys) {
    const text = scalar(agent[key]);
    if (text === undefined) invalid();
    plain[key] = text;
  }

  let normalized: Record<string, unknown> | undefined;
  try {
    normalized = normalizeAgentAssertions(plain) as Record<string, unknown> | undefined;
  } catch {
    invalid();
  }
  if (keys.some((key) => normalized?.[key] !== plain[key])) invalid();
}

function validateAuthor(
  author: unknown,
  principal: string,
  where: Record<string, unknown>,
  stamped: boolean,
): void {
  if (
    !isMap(author) ||
    Object.keys(author).some((k) => !["principal", "displayName", "driver", "agent"].includes(k))
  )
    reject(
      REJECTION.INVALID_VALUE,
      own(author, "actor")
        ? "A synced author cannot carry an actor"
        : "author must be { principal, displayName, driver, agent? }",
      where,
    );
  if (own(author, "agent")) {
    validateAgent(author.agent, where);
    // A build without the feature gates on the stamp, so an agent never lands
    // in a document that lacks it.
    if (!stamped)
      reject(
        REJECTION.INVALID_VALUE,
        `author.agent needs the ${COMMENT_AGENT_FEATURE} stamp`,
        where,
      );
  }
  if (scalar(author.principal) !== principal)
    reject(REJECTION.AUTHOR_MISMATCH, "A new entry's author must be the acting principal", where);
  for (const key of ["displayName", "driver"])
    if (own(author, key) && scalar(author[key]) === undefined)
      reject(REJECTION.INVALID_VALUE, `author.${key} must be a string`, where);
  if (!boundedString(author.displayName ?? "-", 256) || !boundedString(author.driver ?? "-", 128))
    reject(REJECTION.INVALID_VALUE, "author labels are too long", where);
}

function validateStatus(status: unknown): boolean {
  const value = isMap(status) ? scalar(status.value) : undefined;
  return (
    isMap(status) &&
    Object.keys(status).every((k) => ["value", "at"].includes(k)) &&
    value !== undefined &&
    (THREAD_STATUSES as readonly string[]).includes(value) &&
    timestamp(status.at)
  );
}

/**
 * A message's current content, on every message a batch creates or
 * touches: its rich text, and `bodyFormat: "plain"` when its author wrote
 * literal text. No other field holds content.
 *
 * The span form is checked only when `contentWritten`: on a new message or
 * a write to its `richText` or `bodyFormat`. It compares the spans with what
 * the editor's `encode` writes today (isEditorForm), so a Wordgard release
 * that encodes differently must not stop people from deleting messages
 * stored before it.
 */
/**
 * Whether `threadId`/`messageId` holds valid comment spans when viewed at a
 * single change head (i.e. before merging concurrent edits).
 */
function validMessageBodyAtHead(
  doc: A.Doc<unknown>,
  head: string,
  threadId: string,
  messageId: string,
): boolean {
  const viewed = A.view(doc, [head]) as { threads?: unknown };
  const threads = viewed.threads;
  if (!isMap(threads) || !own(threads, threadId)) return false;
  const thread = threads[threadId];
  if (!isMap(thread) || !isMap(thread.messages) || !own(thread.messages, messageId)) return false;
  const message = thread.messages[messageId];
  if (!isMap(message)) return false;
  try {
    const spans = historicalText(viewed, message).spans;
    validateCommentSpans(spans);
    return true;
  } catch {
    return false;
  }
}

function validateBody(
  message: Record<string, unknown>,
  where: Record<string, unknown>,
  {
    contentWritten = true,
    isMergeConflict,
  }: { contentWritten?: boolean; isMergeConflict?: () => boolean } = {},
): void {
  for (const key of Object.keys(message))
    if (!(MESSAGE_FIELDS as readonly string[]).includes(key))
      reject(REJECTION.UNKNOWN_PATH, "Unknown message field", { ...where, field: key });
  if (own(message, "bodyFormat") && scalar(message.bodyFormat) !== PLAIN_FORMAT)
    reject(REJECTION.INVALID_VALUE, 'bodyFormat must be "plain"', where);
  // The shared content rule (comment-content.ts): the same one the tools and
  // the browser apply before writing, so an honest write always passes here.

  let spans: A.Span[];
  try {
    spans = A.spans(message, ["richText"]);
  } catch {
    reject(REJECTION.INVALID_VALUE, "richText must be rich text", where);
  }
  try {
    validateCommentSpans(spans);
  } catch (error) {
    const code = isMergeConflict?.() ? REJECTION.MERGE_CONFLICT : REJECTION.INVALID_VALUE;
    reject(code, error instanceof Error ? error.message : "Invalid comment content", where);
  }
  if (contentWritten && !isEditorForm(spans))
    reject(REJECTION.OUTDATED_FORM, "Comment spans must be in the Pages editor's form", where);
}

/**
 * Mutable message fields; author-only once the message exists.
 */
function validateMessageEdits(
  message: unknown,
  where: Record<string, unknown>,
  options?: { contentWritten?: boolean; isMergeConflict?: () => boolean },
): void {
  if (!isMap(message)) reject(REJECTION.INVALID_VALUE, "Message must be a map", where);
  validateBody(message, where, options);
  const deleted = message.deletedAt;
  if (deleted !== null && deleted !== undefined && !timestamp(deleted))
    reject(REJECTION.INVALID_VALUE, "deletedAt must be null or a timestamp", where);
}

function validateNewMessage(
  message: unknown,
  principal: string,
  where: Record<string, unknown>,
  stamped: boolean,
): void {
  if (!isMap(message)) reject(REJECTION.INVALID_VALUE, "Message must be a map", where);
  for (const key of Object.keys(message))
    if (!(MESSAGE_FIELDS as readonly string[]).includes(key))
      reject(REJECTION.UNKNOWN_PATH, "Unknown message field", { ...where, field: key });
  validateAuthor(message.author, principal, where, stamped);
  if (!timestamp(message.createdAt))
    reject(REJECTION.INVALID_VALUE, "createdAt must be a timestamp", where);
  validateMessageEdits(message, where);
}

/** Entity IDs grouped by thread. Nested maps keep every (thread, ID) pair
 * distinct, whatever characters the IDs contain. */
export class EntitySet {
  #threads: Map<string, Set<string>> = new Map();

  add(threadId: string, id: string) {
    let ids = this.#threads.get(threadId);
    if (!ids) this.#threads.set(threadId, (ids = new Set()));
    ids.add(id);
  }

  has(threadId: string, id: string): boolean {
    return this.#threads.get(threadId)?.has(id) ?? false;
  }

  *[Symbol.iterator](): Generator<[string, string], void, undefined> {
    for (const [threadId, ids] of this.#threads) for (const id of ids) yield [threadId, id];
  }
}

function requireSafeIds(full: readonly A.Prop[], where: Record<string, unknown>): void {
  if (!safeId(full[1])) reject(REJECTION.INVALID_ID, "Invalid thread ID", where);
  if (full.length >= 4 && full[2] === "messages" && !safeId(full[3]))
    reject(REJECTION.INVALID_ID, "Invalid message ID", where);
}

function singleCreate(
  container: Record<string, unknown>,
  key: string,
  where: Record<string, unknown>,
): void {
  if (conflictValues(container, key).length !== 1)
    reject(REJECTION.CONFLICTING_CREATE, "A created entry must have exactly one value", where);
}

function validateNewThread(
  threads: Record<string, unknown>,
  threadId: string,
  principal: string,
  stamped: boolean,
  features: readonly string[],
): void {
  const where = { thread: threadId };
  singleCreate(threads, threadId, where);
  const thread = threads[threadId];
  if (!isMap(thread)) reject(REJECTION.INVALID_VALUE, "Thread must be a map", where);
  for (const key of Object.keys(thread))
    if (!(THREAD_FIELDS as readonly string[]).includes(key))
      reject(REJECTION.UNKNOWN_PATH, "Unknown thread field", { ...where, field: key });
  validateAuthor(thread.author, principal, where, stamped);
  if (!timestamp(thread.createdAt))
    reject(REJECTION.INVALID_VALUE, "createdAt must be a timestamp", where);
  if (!validateStatus(thread.status))
    reject(REJECTION.INVALID_VALUE, "Thread status must be open or resolved", where);
  if (!validateAnchor(thread.target, features))
    reject(REJECTION.INVALID_VALUE, "Invalid thread anchor", where);
  if (!isMap(thread.messages))
    reject(REJECTION.INVALID_VALUE, "A new thread needs a messages map", where);
  const messageIds = Object.keys(thread.messages);
  if (!messageIds.length)
    reject(REJECTION.INVALID_VALUE, "A new thread needs its first message", where);
  for (const id of messageIds) {
    if (!safeId(id)) reject(REJECTION.INVALID_ID, "Invalid message ID", { ...where, message: id });
    singleCreate(thread.messages, id, { ...where, message: id });
    validateNewMessage(thread.messages[id], principal, { ...where, message: id }, stamped);
  }
}

function allowed(
  ctx: AdmissionContext,
  action: string,
  thread: AuthoredEntity,
  message: AuthoredEntity,
  code: string | undefined,
  where: Record<string, unknown>,
): void {
  const decision = commentDecision({
    action,
    role: ctx.role,
    principal: ctx.principal,
    thread,
    message,
  });
  if (!decision.allowed) reject(code ?? REJECTION.NOT_ALLOWED, decision.message, where);
}

/**
 * Decide one operation against the admission document. `full` is the
 * path the op writes: the object's path, plus the key for a map operation.
 * Returns nothing; records touched entities in `plan`.
 */
function checkOperation(op: AutomergeOp, full: readonly A.Prop[], ctx: AdmissionContext): void {
  const { plan } = ctx;
  const where = { path: full };
  if (full[0] === "schema") {
    plan.schema = true;
    return;
  }
  if (full[0] !== "threads") reject(REJECTION.UNKNOWN_PATH, "Unknown path", where);
  if (full.length === 1) reject(REJECTION.IMMUTABLE_FIELD, "threads cannot be replaced", where);
  requireSafeIds(full, where);
  const threadId = full[1] as string;
  const before = ctx.thread(threadId) as Record<string, unknown> | undefined;
  const isCreate = op.action === "makeMap" && op.pred.length === 0;
  if (full.length === 2) {
    if (before) {
      if (op.action !== "del")
        reject(REJECTION.THREAD_REPLACE, "An existing thread cannot be replaced", where);
      allowed(ctx, "delete_thread", before, undefined, REJECTION.NOT_THREAD_AUTHOR, where);
      plan.deletedThreads.add(threadId);
      return;
    }
    // Deleting a thread that is already gone changes nothing visible.
    if (op.action === "del") return;
    if (!isCreate) reject(REJECTION.INVALID_CREATE, "A thread is created as a new map", where);
    plan.newThreads.add(threadId);
    return;
  }
  // Everything under a thread the batch is creating is checked as a whole
  // once the batch is merged.
  if (!before) {
    plan.newThreads.add(threadId);
    return;
  }
  const field = full[2];
  switch (field) {
    case "status":
      // Any commenter resolves or reopens; the stored value is checked after.
      plan.status.add(threadId);
      return;
    case "target":
      allowed(ctx, "move_anchor", before, undefined, REJECTION.NOT_THREAD_AUTHOR, where);
      plan.anchors.add(threadId);
      return;
    case "author":
    case "createdAt":
      return reject(REJECTION.IMMUTABLE_FIELD, `${field} is immutable`, where);
    case "messages":
      return checkMessageOperation(op, full, ctx, threadId, before, isCreate, where);
    default:
      reject(REJECTION.UNKNOWN_PATH, "Unknown thread field", where);
  }
}

function checkMessageOperation(
  op: AutomergeOp,
  full: readonly A.Prop[],
  ctx: AdmissionContext,
  threadId: string,
  thread: Record<string, unknown>,
  isCreate: boolean,
  where: Record<string, unknown>,
): void {
  if (full.length === 3) reject(REJECTION.IMMUTABLE_FIELD, "messages cannot be replaced", where);
  const messageId = full[3] as string;
  const before = ctx.read(thread.messages, messageId) as AuthoredEntity;
  if (full.length === 4) {
    if (before)
      reject(
        op.action === "del" ? REJECTION.MESSAGE_DELETE : REJECTION.MESSAGE_REPLACE,
        "An existing message cannot be removed or replaced; set deletedAt instead",
        where,
      );
    if (op.action === "del") return;
    if (!isCreate) reject(REJECTION.INVALID_CREATE, "A message is created as a new map", where);
    ctx.plan.newMessages.add(threadId, messageId);
    return;
  }
  if (!before) {
    ctx.plan.newMessages.add(threadId, messageId);
    return;
  }
  const field = full[4];
  if (field === "author" || field === "createdAt")
    reject(REJECTION.IMMUTABLE_FIELD, `${field} is immutable`, where);
  if (typeof field !== "string" || !(MESSAGE_EDITABLE as readonly string[]).includes(field))
    reject(REJECTION.UNKNOWN_PATH, "Unknown message field", where);
  allowed(ctx, "edit", thread, before, REJECTION.NOT_MESSAGE_AUTHOR, where);
  if ((CONTENT_FIELDS as readonly string[]).includes(field)) {
    ctx.plan.contentWrites.add(threadId, messageId);
    let byMessage = ctx.plan.contentWriteChanges.get(threadId);
    if (!byMessage) ctx.plan.contentWriteChanges.set(threadId, (byMessage = new Map()));
    let hashes = byMessage.get(messageId);
    if (!hashes) byMessage.set(messageId, (hashes = new Set()));
    hashes.add(ctx.currentHash);
  }
  ctx.plan.editedMessages.add(threadId, messageId);
}

/**
 * Maximal heads among `hashes` (hashes not listed as a dependency of another
 * hash in the same set). Used to judge only the changes that actually wrote a
 * conflicted message's content, excluding later unrelated descendant actions.
 */
function maximalHeads(
  hashes: ReadonlySet<string> | undefined,
  changeDeps: ReadonlyMap<string, readonly string[]>,
): string[] {
  if (!hashes || hashes.size === 0) return [];
  // Single linear traversal with a shared visited set: seed with every
  // candidate's direct dependencies and mark any reachable candidate superseded.
  const superseded = new Set<string>();
  const visited = new Set<string>();
  const stack: string[] = [];
  for (const hash of hashes) {
    for (const dep of changeDeps.get(hash) ?? []) {
      if (!visited.has(dep)) {
        visited.add(dep);
        stack.push(dep);
      }
    }
  }
  while (stack.length) {
    const dep = stack.pop()!;
    if (hashes.has(dep)) superseded.add(dep);
    for (const next of changeDeps.get(dep) ?? []) {
      if (!visited.has(next)) {
        visited.add(next);
        stack.push(next);
      }
    }
  }
  return [...hashes].filter((hash) => !superseded.has(hash));
}

function finalize(after: A.Doc<unknown>, plan: AdmissionPlan, ctx: AdmissionContext): void {
  const { principal } = ctx;
  const threads = (after as { threads?: unknown }).threads;
  if (!isMap(threads)) reject(REJECTION.INVALID_VALUE, "threads must be a map");
  // Check the resulting schema stamp BEFORE feature-dependent entity/span
  // validation so a newer client writing a new mark or anchor alongside its
  // feature stamp receives non-blocking `unsupported_feature` rather than
  // blocking `invalid_value`. Ownership/authority checks already ran per op.
  if (plan.schema) {
    const refused = schemaStampRefusal(after, { before: ctx.admitted, known: ctx.features });
    if (refused) {
      const code =
        refused.kind === "removed"
          ? REJECTION.IMMUTABLE_FIELD
          : refused.kind === "unsupported"
            ? REJECTION.UNSUPPORTED_FEATURE
            : REJECTION.INVALID_VALUE;
      reject(code, refused.message, { features: refused.features });
    }
  }
  const features = documentFeatures(after);
  const stamped = features.includes(COMMENT_AGENT_FEATURE);
  for (const threadId of plan.newThreads)
    if (own(threads, threadId)) validateNewThread(threads, threadId, principal, stamped, features);
  for (const [threadId, messageId] of plan.newMessages) {
    if (plan.newThreads.has(threadId) || !own(threads, threadId)) continue;
    const thread = threads[threadId];
    if (!isMap(thread) || !isMap(thread.messages) || !own(thread.messages, messageId)) continue;
    const where = { thread: threadId, message: messageId };
    singleCreate(thread.messages, messageId, where);
    validateNewMessage(thread.messages[messageId], principal, where, stamped);
  }
  for (const [threadId, messageId] of plan.editedMessages) {
    const thread = own(threads, threadId) ? threads[threadId] : undefined;
    if (!isMap(thread) || !isMap(thread.messages) || !own(thread.messages, messageId)) continue;
    validateMessageEdits(
      thread.messages[messageId],
      { thread: threadId, message: messageId },
      {
        contentWritten: plan.contentWrites.has(threadId, messageId),
        isMergeConflict: () => {
          const heads = maximalHeads(
            plan.contentWriteChanges.get(threadId)?.get(messageId),
            ctx.changeDeps,
          );
          return (
            heads.length > 0 &&
            heads.every((head) => validMessageBodyAtHead(after, head, threadId, messageId))
          );
        },
      },
    );
  }
  for (const threadId of plan.status) {
    if (!own(threads, threadId)) continue;
    const thread = threads[threadId];
    // Any commenter may write status, so every stored value must be valid:
    // a losing value could surface later under someone else's change. A
    // thread that is not a map holds no status, which is refused like any
    // other missing one.
    const values = isMap(thread) ? conflictValues(thread, "status") : [];
    if (!values.length || values.some((value) => !validateStatus(value)))
      reject(REJECTION.INVALID_VALUE, "Thread status must be open or resolved", {
        thread: threadId,
      });
  }
  for (const threadId of plan.anchors) {
    if (!own(threads, threadId)) continue;
    const thread = threads[threadId];
    // A thread that is not a map has no anchor to validate, so it is refused.
    if (!validateAnchor(isMap(thread) ? thread.target : undefined, features))
      reject(REJECTION.INVALID_VALUE, "Invalid thread anchor", { thread: threadId });
  }
}

/**
 * Decide one batch against the admission document.
 * @param admitted every change accepted so far; never modified
 * @param changes encoded Automerge changes from one signer
 * @param principal the signer's authenticated principal
 * @param options `role` is the principal's Page role (comment-rules.ts). `actorPrincipal`
 * returns the principal that first wrote with an Automerge actor ID, so one
 * account cannot write under another's actor. `features` are the schema
 * features a stamp may name; this build's by default.
 * @returns `next` is `admitted` plus the batch, owned by the caller.
 */
export function admitCommentChanges(
  admitted: A.Doc<unknown>,
  changes: Uint8Array[],
  principal: string,
  options: {
    role?: string;
    actorPrincipal?: (actor: string) => string | undefined;
    features?: readonly string[];
  } = {},
):
  | { ok: true; next: A.Doc<unknown>; actors: string[]; stats: AdmissionStats }
  | {
      ok: false;
      reason: { code: string; message: string; change?: string; details?: Record<string, unknown> };
      stats: AdmissionStats;
    } {
  const stats: AdmissionStats = { changes: 0, ops: 0, pathLookups: 0, entityReads: 0 };
  if (typeof principal !== "string" || !principal.length)
    return {
      ok: false,
      reason: { code: REJECTION.INVALID_PRINCIPAL, message: "A principal is required" },
      stats,
    };
  if (
    typeof options.role !== "string" ||
    !(COMMENTING_ROLES as readonly string[]).includes(options.role)
  )
    return {
      ok: false,
      reason: { code: REJECTION.NOT_ALLOWED, message: "Commenting needs comment access" },
      stats,
    };

  let candidate: A.Doc<unknown> | undefined;

  let current: string | undefined;
  try {
    const decoded: A.DecodedChange[] = [];
    for (const bytes of changes) {
      try {
        decoded.push(A.decodeChange(bytes));
      } catch {
        reject(REJECTION.MALFORMED_CHANGE, "Change could not be decoded");
      }
    }
    // Changes the admission document already holds were accepted before.
    // Applying them again is a no-op, so only new changes are attributed.
    const fresh = decoded.filter((change) => !A.hasHeads(admitted, [change.hash]));

    const actors: Set<string> = new Set();
    for (const change of fresh) {
      current = change.hash;
      const owner = options.actorPrincipal?.(change.actor);
      if (owner !== undefined && owner !== principal)
        reject(REJECTION.ACTOR_CLAIMED, "This Automerge actor belongs to another principal");
      actors.add(change.actor);
    }
    current = undefined;
    candidate = A.clone(admitted);
    try {
      candidate = A.applyChanges(candidate, changes)[0];
    } catch (error) {
      reject(
        REJECTION.MALFORMED_CHANGE,
        error instanceof Error ? error.message : "Changes could not be applied",
      );
    }
    // A change with missing dependencies would wait in the queue and apply
    // later, unchecked, when another peer supplies them.
    const hashes = fresh.map((change) => change.hash);
    if (!A.hasHeads(candidate, hashes))
      reject(REJECTION.MISSING_DEPENDENCIES, "The batch depends on changes this document lacks");

    const backend = A.getBackend(candidate);

    const paths: Map<string, A.Prop[]> = new Map();

    const resolve = (obj: A.ObjID, hash: string): A.Prop[] | undefined => {
      if (obj === "_root") return [];
      const cached = paths.get(obj);
      if (cached) return cached;
      stats.pathLookups++;
      let path = backend.objInfo(obj).path;
      if (path) paths.set(obj, path);
      else {
        stats.pathLookups++;
        path = backend.objInfo(obj, [hash]).path;
      }
      return path;
    };

    const reads: Map<string, unknown> = new Map();

    const read = (container: unknown, key: string): unknown => {
      if (!own(container, key)) return undefined;
      stats.entityReads++;
      return (container as Record<string, unknown>)[key];
    };

    const changeDeps = new Map<string, readonly string[]>(
      fresh.map((change) => [change.hash, change.deps]),
    );
    const ctx: AdmissionContext = {
      principal,
      role: options.role,
      features: options.features ?? BUILD_FEATURES,
      admitted,
      currentHash: "",
      changeDeps,
      read,
      thread: (threadId) => {
        if (!reads.has(threadId))
          reads.set(threadId, read((admitted as { threads?: unknown }).threads, threadId));
        return reads.get(threadId);
      },
      plan: {
        newThreads: new Set(),
        deletedThreads: new Set(),
        newMessages: new EntitySet(),
        editedMessages: new EntitySet(),
        contentWrites: new EntitySet(),
        contentWriteChanges: new Map(),
        status: new Set(),
        anchors: new Set(),
        schema: false,
      },
    };
    for (const change of fresh) {
      current = change.hash;
      ctx.currentHash = change.hash;
      stats.changes++;
      for (const op of change.ops) {
        stats.ops++;
        const path = resolve(op.obj, change.hash);
        if (!path) reject(REJECTION.UNRESOLVED_OBJECT, "Operation targets an unknown object");
        checkOperation(op, op.key === undefined ? path : [...path, op.key], ctx);
      }
    }
    current = undefined;
    finalize(candidate, ctx.plan, ctx);
    return { ok: true, next: candidate, actors: [...actors], stats };
  } catch (error) {
    if (candidate) A.free(candidate);
    if (!(error instanceof Rejection)) throw error;
    return {
      ok: false,
      reason: {
        code: error.code,
        message: error.message,
        ...(current && { change: current }),
        ...(Object.keys(error.details).length && { details: error.details }),
      },
      stats,
    };
  }
}
