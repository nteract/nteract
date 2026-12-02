// @ts-check
import * as A from "@automerge/automerge/slim";
import { PLAIN_FORMAT, isEditorForm, validateCommentSpans } from "./comment-content.mjs";
import {
  COMMENT_AGENT_FEATURE,
  COMMENT_QUOTE_FEATURE,
  COMMENT_QUOTE_LENGTH,
  MESSAGE_EDITABLE,
  MESSAGE_FIELDS,
  THREAD_FIELDS,
  THREAD_STATUSES,
} from "./comments-doc.mjs";
import { COMMENTING_ROLES, commentDecision } from "./comment-rules.mjs";
import { BUILD_FEATURES, documentFeatures } from "./schema-features.mjs";
import { normalizeAgentAssertions } from "../shared/client-provenance.mjs";

/**
 * @typedef {import("./comments-doc.mjs").CommentsDoc} CommentsDoc
 * @typedef {import("./comments-doc.mjs").CommentThread} CommentThread
 * @typedef {import("./comments-doc.mjs").CommentMessage} CommentMessage
 * @typedef {import("./comment-rules.mjs").AuthoredEntity} AuthoredEntity
 * @typedef {A.DecodedChange["ops"][number]} AutomergeOp
 * @typedef {(typeof REJECTION)[keyof typeof REJECTION]} RejectionCode
 * @typedef {{
 *   newThreads: Set<string>;
 *   deletedThreads: Set<string>;
 *   newMessages: EntitySet;
 *   editedMessages: EntitySet;
 *   contentWrites: EntitySet;
 *   status: Set<string>;
 *   anchors: Set<string>;
 *   schema: boolean;
 * }} AdmissionPlan
 * @typedef {{
 *   principal: string;
 *   role: string;
 *   features: readonly string[];
 *   stamped: () => string[];
 *   read: (container: unknown, key: string) => unknown;
 *   thread: (threadId: string) => unknown;
 *   plan: AdmissionPlan;
 * }} AdmissionContext
 * @typedef {{
 *   changes: number;
 *   ops: number;
 *   pathLookups: number;
 *   entityReads: number;
 * }} AdmissionStats
 */

/** Per-author admission for a comments document (shape in comments-doc.mjs).
 *
 * `admitCommentChanges(admitted, changes, principal, { role })` decides
 * whether one incoming batch of Automerge changes is acceptable from one
 * authenticated principal holding one Page role. The caller has already
 * granted that principal the `comment` capability and attributes every new
 * change in the batch to it. The record signer is the attribution source:
 * Automerge actor IDs are not authenticated. What each role may do is
 * comment-rules.mjs's table; this module maps every operation onto it.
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
 * validation per touched entity. `A.clone` and `applyChanges` are linear in
 * document size; adopting `next` keeps that to one clone per batch.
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
  // Spans out of the editor's form, as an earlier build wrote them. A stale
  // tab isn't an attack, so this refusal never blocks the key
  // (sync/comments.mjs BLOCKING); the tab must reload (viewer protocol 3).
  OUTDATED_FORM: "outdated_form",
});

const MAX_ID_LENGTH = 128;
/** Message fields whose write changes its content, so admission checks the
 * span form again. */
const CONTENT_FIELDS = Object.freeze(["richText", "bodyFormat"]);
const MAX_FIELD_LENGTH = 512;

class Rejection extends Error {
  /**
   * @param {string} code
   * @param {string} message
   * @param {Record<string, unknown>} [details]
   */
  constructor(code, message, details = {}) {
    super(message);
    /** @type {string} */
    this.code = code;
    /** @type {Record<string, unknown>} */
    this.details = details;
  }
}
/**
 * @param {string} code
 * @param {string} message
 * @param {Record<string, unknown>} [details]
 * @returns {never}
 */
const reject = (code, message, details) => {
  throw new Rejection(code, message, details);
};

/** Strings may be immutable or collaborative text; both read as strings.
 * @param {unknown} value
 * @returns {string | undefined}
 */
function scalar(value) {
  if (typeof value === "string") return value;
  if (A.isImmutableString(value)) return String(value);
  return undefined;
}
/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
const isMap = (value) =>
  value !== null &&
  typeof value === "object" &&
  !Array.isArray(value) &&
  !A.isImmutableString(value) &&
  !(value instanceof Date) &&
  !(value instanceof Uint8Array);
/**
 * @param {unknown} object
 * @param {string} key
 * @returns {boolean}
 */
const own = (object, key) => isMap(object) && Object.hasOwn(object, key);
/** Thread and message IDs: the writers' UUIDs, or any short base64url-style
 * key. No separators or control characters, so an ID never reads as two.
 * Every ID is checked before it is used as a lookup key. */
const ID_PATTERN = new RegExp(`^[A-Za-z0-9_-]{1,${MAX_ID_LENGTH}}$`);
/**
 * @param {unknown} id
 * @returns {id is string}
 */
const safeId = (id) => typeof id === "string" && ID_PATTERN.test(id);
/**
 * @param {unknown} value
 * @param {number} [max]
 * @returns {boolean}
 */
const boundedString = (value, max = MAX_FIELD_LENGTH) => {
  const text = scalar(value);
  return text !== undefined && text.length > 0 && text.length <= max;
};
/**
 * @param {unknown} value
 * @returns {boolean}
 */
const timestamp = (value) => {
  const text = scalar(value);
  return boundedString(value, 64) && text !== undefined && !Number.isNaN(Date.parse(text));
};

/** Every value currently stored at `key`, including conflict losers.
 * @param {Record<string, unknown>} object
 * @param {string} key
 * @returns {unknown[]}
 */
function conflictValues(object, key) {
  const conflicts = A.getConflicts(object, key);
  if (conflicts) return Object.values(conflicts);
  return own(object, key) ? [object[key]] : [];
}

/**
 * @param {unknown} anchor
 * @param {boolean} quotes
 * @returns {boolean}
 */
function validateAnchor(anchor, quotes) {
  /** @param {unknown} value */
  const endpoint = (value) =>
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
      Object.keys(anchor).every((k) => ["kind", "anchor", "head", "quote"].includes(k)) &&
      (!own(anchor, "quote") || (quotes && boundedString(anchor.quote, COMMENT_QUOTE_LENGTH))) &&
      endpoint(anchor.anchor) &&
      endpoint(anchor.head)
    );
  return false;
}

/** `author.agent` is `{ name?, model? }` in the bounds of the request
 * assertions it came from, with no other key and no untrimmed text.
 * @param {unknown} agent
 * @param {Record<string, unknown>} where
 * @returns {void}
 */
function validateAgent(agent, where) {
  /** @returns {never} */
  const invalid = () =>
    reject(REJECTION.INVALID_VALUE, "author.agent must be { name?, model? } within bounds", where);
  if (!isMap(agent)) invalid();
  const keys = Object.keys(agent);
  if (!keys.length || keys.some((k) => !["name", "model"].includes(k))) invalid();
  /** @type {Record<string, string>} */
  const plain = {};
  for (const key of keys) {
    const text = scalar(agent[key]);
    if (text === undefined) invalid();
    plain[key] = text;
  }
  /** @type {Record<string, unknown> | undefined} */
  let normalized;
  try {
    normalized = /** @type {Record<string, unknown> | undefined} */ (
      normalizeAgentAssertions(plain)
    );
  } catch {
    invalid();
  }
  if (keys.some((key) => normalized?.[key] !== plain[key])) invalid();
}

/**
 * @param {unknown} author
 * @param {string} principal
 * @param {Record<string, unknown>} where
 * @param {boolean} stamped
 * @returns {void}
 */
function validateAuthor(author, principal, where, stamped) {
  if (
    !isMap(author) ||
    Object.keys(author).some((k) => !["principal", "displayName", "driver", "agent"].includes(k))
  )
    reject(
      REJECTION.INVALID_VALUE,
      "author must be { principal, displayName, driver, agent? }",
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

/**
 * @param {unknown} status
 * @returns {boolean}
 */
function validateStatus(status) {
  const value = isMap(status) ? scalar(status.value) : undefined;
  return (
    isMap(status) &&
    Object.keys(status).every((k) => ["value", "at"].includes(k)) &&
    value !== undefined &&
    /** @type {readonly string[]} */ (THREAD_STATUSES).includes(value) &&
    timestamp(status.at)
  );
}

/** A message's current content, on every message a batch creates or
 * touches: its rich text, and `bodyFormat: "plain"` when its author wrote
 * literal text. No other field holds content.
 *
 * The span form is checked only when `contentWritten`: on a new message or
 * a write to its `richText` or `bodyFormat`. It compares the spans with what
 * the editor's `encode` writes today (isEditorForm), so a Wordgard release
 * that encodes differently must not stop people from deleting messages
 * stored before it.
 * @param {Record<string, unknown>} message
 * @param {Record<string, unknown>} where
 * @param {{ contentWritten?: boolean }} [options]
 * @returns {void}
 */
function validateBody(message, where, { contentWritten = true } = {}) {
  for (const key of Object.keys(message))
    if (!(/** @type {readonly string[]} */ (MESSAGE_FIELDS).includes(key)))
      reject(REJECTION.UNKNOWN_PATH, "Unknown message field", { ...where, field: key });
  if (own(message, "bodyFormat") && scalar(message.bodyFormat) !== PLAIN_FORMAT)
    reject(REJECTION.INVALID_VALUE, 'bodyFormat must be "plain"', where);
  // The shared content rule (comment-content.mjs): the same one the tools and
  // the browser apply before writing, so an honest write always passes here.
  /** @type {A.Span[]} */
  let spans;
  try {
    spans = A.spans(message, ["richText"]);
  } catch {
    reject(REJECTION.INVALID_VALUE, "richText must be rich text", where);
  }
  try {
    validateCommentSpans(spans);
  } catch (error) {
    reject(
      REJECTION.INVALID_VALUE,
      error instanceof Error ? error.message : "Invalid comment content",
      where,
    );
  }
  if (contentWritten && !isEditorForm(spans))
    reject(REJECTION.OUTDATED_FORM, "Comment spans must be in the Pages editor's form", where);
}

/** Mutable message fields; author-only once the message exists.
 * @param {unknown} message
 * @param {Record<string, unknown>} where
 * @param {{ contentWritten?: boolean }} [options]
 * @returns {void}
 */
function validateMessageEdits(message, where, options) {
  if (!isMap(message)) reject(REJECTION.INVALID_VALUE, "Message must be a map", where);
  validateBody(message, where, options);
  const deleted = message.deletedAt;
  if (deleted !== null && deleted !== undefined && !timestamp(deleted))
    reject(REJECTION.INVALID_VALUE, "deletedAt must be null or a timestamp", where);
}

/**
 * @param {unknown} message
 * @param {string} principal
 * @param {Record<string, unknown>} where
 * @param {boolean} stamped
 * @returns {void}
 */
function validateNewMessage(message, principal, where, stamped) {
  if (!isMap(message)) reject(REJECTION.INVALID_VALUE, "Message must be a map", where);
  for (const key of Object.keys(message))
    if (!(/** @type {readonly string[]} */ (MESSAGE_FIELDS).includes(key)))
      reject(REJECTION.UNKNOWN_PATH, "Unknown message field", { ...where, field: key });
  validateAuthor(message.author, principal, where, stamped);
  if (!timestamp(message.createdAt))
    reject(REJECTION.INVALID_VALUE, "createdAt must be a timestamp", where);
  validateMessageEdits(message, where);
}

/** Entity IDs grouped by thread. Nested maps keep every (thread, ID) pair
 * distinct, whatever characters the IDs contain. */
export class EntitySet {
  /** @type {Map<string, Set<string>>} */
  #threads = new Map();
  /**
   * @param {string} threadId
   * @param {string} id
   */
  add(threadId, id) {
    let ids = this.#threads.get(threadId);
    if (!ids) this.#threads.set(threadId, (ids = new Set()));
    ids.add(id);
  }
  /**
   * @param {string} threadId
   * @param {string} id
   * @returns {boolean}
   */
  has(threadId, id) {
    return this.#threads.get(threadId)?.has(id) ?? false;
  }
  /** @returns {Generator<[string, string], void, undefined>} */
  *[Symbol.iterator]() {
    for (const [threadId, ids] of this.#threads) for (const id of ids) yield [threadId, id];
  }
}

/**
 * @param {readonly A.Prop[]} full
 * @param {Record<string, unknown>} where
 * @returns {void}
 */
function requireSafeIds(full, where) {
  if (!safeId(full[1])) reject(REJECTION.INVALID_ID, "Invalid thread ID", where);
  if (full.length >= 4 && full[2] === "messages" && !safeId(full[3]))
    reject(REJECTION.INVALID_ID, "Invalid message ID", where);
}

/**
 * @param {Record<string, unknown>} container
 * @param {string} key
 * @param {Record<string, unknown>} where
 * @returns {void}
 */
function singleCreate(container, key, where) {
  if (conflictValues(container, key).length !== 1)
    reject(REJECTION.CONFLICTING_CREATE, "A created entry must have exactly one value", where);
}

/**
 * @param {Record<string, unknown>} threads
 * @param {string} threadId
 * @param {string} principal
 * @param {boolean} stamped
 * @param {boolean} quotes
 * @returns {void}
 */
function validateNewThread(threads, threadId, principal, stamped, quotes) {
  const where = { thread: threadId };
  singleCreate(threads, threadId, where);
  const thread = threads[threadId];
  if (!isMap(thread)) reject(REJECTION.INVALID_VALUE, "Thread must be a map", where);
  for (const key of Object.keys(thread))
    if (!(/** @type {readonly string[]} */ (THREAD_FIELDS).includes(key)))
      reject(REJECTION.UNKNOWN_PATH, "Unknown thread field", { ...where, field: key });
  validateAuthor(thread.author, principal, where, stamped);
  if (!timestamp(thread.createdAt))
    reject(REJECTION.INVALID_VALUE, "createdAt must be a timestamp", where);
  if (!validateStatus(thread.status))
    reject(REJECTION.INVALID_VALUE, "Thread status must be open or resolved", where);
  if (!validateAnchor(thread.target, quotes))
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

/**
 * @param {AdmissionContext} ctx
 * @param {string} action
 * @param {AuthoredEntity} thread
 * @param {AuthoredEntity} message
 * @param {string | undefined} code
 * @param {Record<string, unknown>} where
 * @returns {void}
 */
function allowed(ctx, action, thread, message, code, where) {
  const decision = commentDecision({
    action,
    role: ctx.role,
    principal: ctx.principal,
    thread,
    message,
  });
  if (!decision.allowed) reject(code ?? REJECTION.NOT_ALLOWED, decision.message, where);
}

/** Decide one operation against the admission document. `full` is the
 * path the op writes: the object's path, plus the key for a map operation.
 * Returns nothing; records touched entities in `plan`.
 * @param {AutomergeOp} op
 * @param {readonly A.Prop[]} full
 * @param {AdmissionContext} ctx
 * @returns {void}
 */
function checkOperation(op, full, ctx) {
  const { plan } = ctx;
  const where = { path: full };
  if (full[0] === "schema") {
    plan.schema = true;
    return;
  }
  if (full[0] !== "threads") reject(REJECTION.UNKNOWN_PATH, "Unknown path", where);
  if (full.length === 1) reject(REJECTION.IMMUTABLE_FIELD, "threads cannot be replaced", where);
  requireSafeIds(full, where);
  const threadId = /** @type {string} */ (full[1]);
  const before = /** @type {Record<string, unknown> | undefined} */ (ctx.thread(threadId));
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

/**
 * @param {AutomergeOp} op
 * @param {readonly A.Prop[]} full
 * @param {AdmissionContext} ctx
 * @param {string} threadId
 * @param {Record<string, unknown>} thread
 * @param {boolean} isCreate
 * @param {Record<string, unknown>} where
 * @returns {void}
 */
function checkMessageOperation(op, full, ctx, threadId, thread, isCreate, where) {
  if (full.length === 3) reject(REJECTION.IMMUTABLE_FIELD, "messages cannot be replaced", where);
  const messageId = /** @type {string} */ (full[3]);
  const before = /** @type {AuthoredEntity} */ (ctx.read(thread.messages, messageId));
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
  if (
    typeof field !== "string" ||
    !(/** @type {readonly string[]} */ (MESSAGE_EDITABLE).includes(field))
  )
    reject(REJECTION.UNKNOWN_PATH, "Unknown message field", where);
  allowed(ctx, "edit", thread, before, REJECTION.NOT_MESSAGE_AUTHOR, where);
  if (/** @type {readonly string[]} */ (CONTENT_FIELDS).includes(field))
    ctx.plan.contentWrites.add(threadId, messageId);
  ctx.plan.editedMessages.add(threadId, messageId);
}

/**
 * @param {A.Doc<unknown>} after
 * @param {AdmissionPlan} plan
 * @param {AdmissionContext} ctx
 * @returns {void}
 */
function finalize(after, plan, ctx) {
  const { principal } = ctx;
  const threads = /** @type {{ threads?: unknown }} */ (after).threads;
  const features = documentFeatures(after);
  const stamped = features.includes(COMMENT_AGENT_FEATURE);
  const quotes = features.includes(COMMENT_QUOTE_FEATURE);
  if (!isMap(threads)) reject(REJECTION.INVALID_VALUE, "threads must be a map");
  for (const threadId of plan.newThreads)
    if (own(threads, threadId)) validateNewThread(threads, threadId, principal, stamped, quotes);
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
      { contentWritten: plan.contentWrites.has(threadId, messageId) },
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
    if (!validateAnchor(isMap(thread) ? thread.target : undefined, quotes))
      reject(REJECTION.INVALID_VALUE, "Invalid thread anchor", { thread: threadId });
  }
  if (plan.schema) {
    // A stamp only names features this host's build knows: an unknown id
    // would make every reader's comments read-only.
    const stamp = documentFeatures(after);
    const unknown = stamp.filter((id) => !ctx.features.includes(id));
    if (unknown.length)
      reject(REJECTION.UNSUPPORTED_FEATURE, "The schema stamp names an unknown feature", {
        features: unknown,
      });
    // A stamp only grows. A build that lacks a feature opens the comments
    // read-only because of its id, so removing one would let that build edit
    // content it can't read.
    const removed = ctx.stamped().filter((id) => !stamp.includes(id));
    if (removed.length)
      reject(REJECTION.IMMUTABLE_FIELD, "A schema stamp's features can't be removed", {
        features: removed,
      });
  }
}

/** Decide one batch against the admission document.
 *
 * @param {A.Doc<unknown>} admitted every change accepted so far; never modified
 * @param {Uint8Array[]} changes encoded Automerge changes from one signer
 * @param {string} principal the signer's authenticated principal
 * @param {{ role?: string, actorPrincipal?: (actor: string) => string | undefined,
 *   features?: readonly string[] }} [options]
 *   `role` is the principal's Page role (comment-rules.mjs). `actorPrincipal`
 *   returns the principal that first wrote with an Automerge actor ID, so one
 *   account cannot write under another's actor. `features` are the schema
 *   features a stamp may name; this build's by default.
 * @returns {{ ok: true, next: A.Doc<unknown>, actors: string[], stats: AdmissionStats }
 *   | { ok: false, reason: { code: string, message: string, change?: string, details?: Record<string, unknown> }, stats: AdmissionStats }}
 *   `next` is `admitted` plus the batch, owned by the caller.
 */
export function admitCommentChanges(admitted, changes, principal, options = {}) {
  /** @type {AdmissionStats} */
  const stats = { changes: 0, ops: 0, pathLookups: 0, entityReads: 0 };
  if (typeof principal !== "string" || !principal.length)
    return {
      ok: false,
      reason: { code: REJECTION.INVALID_PRINCIPAL, message: "A principal is required" },
      stats,
    };
  if (
    typeof options.role !== "string" ||
    !(/** @type {readonly string[]} */ (COMMENTING_ROLES).includes(options.role))
  )
    return {
      ok: false,
      reason: { code: REJECTION.NOT_ALLOWED, message: "Commenting needs comment access" },
      stats,
    };
  /** @type {A.Doc<unknown> | undefined} */
  let candidate;
  /** @type {string | undefined} */
  let current;
  try {
    /** @type {A.DecodedChange[]} */
    const decoded = [];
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
    /** @type {Set<string>} */
    const actors = new Set();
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
    /** @type {Map<string, A.Prop[]>} */
    const paths = new Map();
    /**
     * @param {A.ObjID} obj
     * @param {string} hash
     * @returns {A.Prop[] | undefined}
     */
    const resolve = (obj, hash) => {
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
    /** @type {Map<string, unknown>} */
    const reads = new Map();
    /**
     * @param {unknown} container
     * @param {string} key
     * @returns {unknown}
     */
    const read = (container, key) => {
      if (!own(container, key)) return undefined;
      stats.entityReads++;
      return /** @type {Record<string, unknown>} */ (container)[key];
    };
    /** @type {AdmissionContext} */
    const ctx = {
      principal,
      role: options.role,
      features: options.features ?? BUILD_FEATURES,
      stamped: () => documentFeatures(admitted),
      read,
      thread: (threadId) => {
        if (!reads.has(threadId))
          reads.set(
            threadId,
            read(/** @type {{ threads?: unknown }} */ (admitted).threads, threadId),
          );
        return reads.get(threadId);
      },
      plan: {
        newThreads: new Set(),
        deletedThreads: new Set(),
        newMessages: new EntitySet(),
        editedMessages: new EntitySet(),
        contentWrites: new EntitySet(),
        status: new Set(),
        anchors: new Set(),
        schema: false,
      },
    };
    for (const change of fresh) {
      current = change.hash;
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
