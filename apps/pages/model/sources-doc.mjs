// @ts-check
import * as A from "@automerge/automerge/slim";
import { WRITER_LIMITS, boundedWriter } from "./author.mjs";
import { validAssetId } from "../shared/image-assets.mjs";
import {
  validSourceName,
  sourceNameHasControl,
  MAX_SOURCE_NAME,
  MAX_SOURCES,
  MAX_SOURCE_IDS,
  SOURCE_ID_PATTERN,
  SOURCE_REVISION_PATTERN,
  INLINE_SOURCE_MEDIA_TYPES,
  INLINE_SOURCE_MAX_BYTES,
  INLINE_SOURCE_BATCH_MAX_BYTES,
} from "../shared/sources.mjs";

export { MAX_SOURCE_NAME, MAX_SOURCES, MAX_SOURCE_IDS };

/**
 * @typedef {import("../types/pages.d.ts").SourcesDoc} SourcesDoc
 * @typedef {import("./author.mjs").StoredAuthor} StoredAuthor
 * @typedef {keyof typeof STATUS} SourceErrorCode
 * @typedef {{
 *   revision: string;
 *   name: string;
 *   media_type: string;
 *   asset_id: string;
 *   at: string;
 *   by: StoredAuthor;
 * }} SourceHistoryState
 * @typedef {{
 *   source_id: string;
 *   name: string;
 *   source_revision: string;
 *   asset_id: string;
 *   media_type: string;
 * }} SourceSummary
 * @typedef {SourceSummary & {
 *   producer: { kind: string; at: string; by: StoredAuthor };
 *   history: SourceHistoryState[];
 *   history_truncated: boolean;
 * }} SourceRecord
 * @typedef {{
 *   source_id: string;
 *   at: string | null;
 *   by: StoredAuthor | null;
 * }} DeletedSourceRecord
 * @typedef {{
 *   op: "set_source";
 *   source_id: string;
 *   name: string;
 *   asset_id?: string;
 *   text?: string;
 *   media_type?: string;
 *   source_revision: string | null;
 * }} SetSourceOperation
 * @typedef {{
 *   op: "delete_source";
 *   source_id: string;
 *   source_revision: string;
 * }} DeleteSourceOperation
 * @typedef {SetSourceOperation | DeleteSourceOperation} SourceOperation
 * @typedef {(
 *   | { op: "set_source"; source_id: string; source_revision: string }
 *   | { op: "delete_source"; source_id: string }
 * )} SourceEditReceipt
 */

/** A Page's named sources live in their own Automerge document, the
 * `pages.sources` type, which only the Page's host writes. Its shape:
 *
 * ```
 * {
 *   sources: {
 *     [source_id]: {
 *       name: string,
 *       revision: string,          // decimal, minted by the host: "1", then +1 per write
 *       current: { media_type: string, asset_id: string },
 *       producer: {
 *         kind: "upload",
 *         at: string,              // ISO 8601, the host's clock when it wrote
 *         by: { principal, displayName, driver, agent?: { name?, model? } },
 *       },
 *       history: [                 // oldest first, at most SOURCE_HISTORY_LIMIT
 *         { revision, name, media_type, asset_id, at, by },
 *       ],
 *     } | {
 *       deleted: true,             // a tombstone: the source was deleted
 *       at?: string,               // ISO 8601, the host's clock when it deleted
 *       by?: { principal, displayName, driver, agent?: { name?, model? } },
 *     }
 *   }
 * }
 * ```
 *
 * A source is a stable id, an editable name and the immutable Page asset it
 * currently names. `producer` is the write that set the entry: `by` is the
 * writer in a comment author's shape (author.mjs), the account the host
 * authenticated and the labels and agent its client asserted. `current` and
 * `producer` are each replaced as one map value, so a reader never pairs one
 * write's asset with another's media type, or one write's time with
 * another's writer. Every write is the host's, serialized in the Page's
 * queue, so `revision` moves once per accepted write.
 *
 * `history` is the source's newest states. The write that creates or changes
 * a source appends its state in the same change and drops states from the
 * front past the cap, so the last state always equals the entry's present
 * name, revision, `current` and `producer`; a read refuses an entry where it
 * doesn't. Older states remain in the document's Automerge history, but no
 * read returns them.
 *
 * A tombstone replaces a deleted source's whole entry. Its id is retired: no
 * read returns it as a source, it still counts toward MAX_SOURCE_IDS, and a
 * write that names it is refused, so the id is never reused. `at` and `by`
 * record the delete the way `producer` records a write; a tombstone written
 * without them holds `deleted: true` alone, and deletedSource reads both
 * forms.
 */

const SOURCE_ID = new RegExp(SOURCE_ID_PATTERN);
const RESERVED = new Set(["constructor", "prototype", "__proto__"]);
const REVISION = new RegExp(SOURCE_REVISION_PATTERN);
const FIELDS = ["op", "source_id", "name", "asset_id", "text", "media_type", "source_revision"];
const DELETE_FIELDS = ["op", "source_id", "source_revision"];

const STATUS = { invalid_source: 400, source_not_found: 404, stale_source: 409 };
/**
 * @param {SourceErrorCode} code
 * @param {string} message
 * @param {Record<string, unknown>} [details]
 * @returns {never}
 */
function fail(code, message, details) {
  throw Object.assign(Error(message), { status: STATUS[code], code, ...(details && { details }) });
}
/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
const isMap = (value) => !!value && typeof value === "object" && !Array.isArray(value);
/**
 * @param {unknown} value
 * @returns {value is string}
 */
const validRevision = (value) =>
  typeof value === "string" && REVISION.test(value) && Number.isSafeInteger(Number(value));
/** Whether `id` is a well-formed source id.
 * @param {unknown} id
 * @returns {id is string}
 */
export const validSourceId = (id) =>
  typeof id === "string" && SOURCE_ID.test(id) && !RESERVED.has(id);
// The reserved ids an agent could otherwise write: the rest fail the pattern.
const RESERVED_NAMED = [...RESERVED].filter((id) => SOURCE_ID.test(id)).join(" or ");

/** Hex of 16 bytes: the genesis actor for a sources document.
 * @param {string} uuid
 * @returns {string}
 */
function genesisActor(uuid) {
  const hex = String(uuid).replaceAll("-", "").toLowerCase();
  if (!/^[0-9a-f]{32}$/.test(hex)) throw Error("Invalid sources document id");
  return hex;
}

/** The sources document's first change. A pure function of the document's
 * id, so writing it twice stores the same change: a host that stored the
 * document and crashed before recording it in the Page record imports the
 * identical genesis again. Nothing else writes with this actor.
 * @param {string} uuid
 * @returns {A.Doc<SourcesDoc>}
 */
export function sourcesGenesis(uuid) {
  return A.change(
    /** @type {A.Doc<SourcesDoc>} */ (A.init({ actor: genesisActor(uuid) })),
    { time: 0, message: "sources document" },
    (doc) => {
      doc.sources = {};
    },
  );
}

/** The source map of a sources document, or an empty object.
 * @param {SourcesDoc | A.Doc<SourcesDoc> | null | undefined} doc
 * @returns {Record<string, Record<string, unknown>>}
 */
const sourceMap = (doc) =>
  isMap(doc?.sources) ? /** @type {Record<string, Record<string, unknown>>} */ (doc.sources) : {};

const AUTHOR_FIELDS = ["principal", "displayName", "driver", "agent"];
const AGENT_FIELDS = ["name", "model"];
/**
 * @param {unknown} value
 * @returns {value is string}
 */
const validTime = (value) =>
  typeof value === "string" && value.length <= 64 && !Number.isNaN(Date.parse(value));
// A writer's labels are stored within WRITER_LIMITS (model/author.mjs). Each
// of a source's 50 history states repeats its writer, so the limits keep a
// single-source read inside read_page's default byte budget.
export { WRITER_LIMITS };
/**
 * @param {unknown} value
 * @param {number} max
 * @returns {value is string}
 */
const within = (value, max) => typeof value === "string" && value.length <= max;
/** Whether `by` is a writer author.mjs builds, within WRITER_LIMITS.
 * @param {unknown} by
 * @returns {by is StoredAuthor}
 */
const validWriter = (by) =>
  isMap(by) &&
  Object.keys(by).every((key) => AUTHOR_FIELDS.includes(key)) &&
  typeof by.principal === "string" &&
  within(by.displayName, WRITER_LIMITS.displayName) &&
  within(by.driver, WRITER_LIMITS.driver) &&
  (by.agent === undefined ||
    (isMap(by.agent) &&
      Object.keys(by.agent).every((key) => AGENT_FIELDS.includes(key)) &&
      (by.agent.name === undefined || within(by.agent.name, WRITER_LIMITS.agentName)) &&
      (by.agent.model === undefined || within(by.agent.model, WRITER_LIMITS.agentModel))));

/** A plain copy of a stored writer.
 * @param {StoredAuthor} by
 * @returns {StoredAuthor}
 */
const writerCopy = (by) => ({
  principal: by.principal,
  displayName: by.displayName,
  driver: by.driver,
  ...(by.agent && { agent: { ...by.agent } }),
});

/** How many states a source's `history` list holds: the newest. */
export const SOURCE_HISTORY_LIMIT = 50;

const STATE_FIELDS = ["revision", "name", "media_type", "asset_id", "at", "by"];
/** A history state as a plain object, or undefined for one no host write
 * stores.
 * @param {unknown} state
 * @returns {SourceHistoryState | undefined}
 */
function stateOf(state) {
  if (
    !isMap(state) ||
    !Object.keys(state).every((key) => STATE_FIELDS.includes(key)) ||
    !validRevision(state.revision) ||
    !validSourceName(state.name) ||
    typeof state.media_type !== "string" ||
    !validAssetId(state.asset_id) ||
    !validTime(state.at) ||
    !validWriter(state.by)
  )
    return undefined;
  return {
    revision: state.revision,
    name: state.name,
    media_type: state.media_type,
    asset_id: state.asset_id,
    at: state.at,
    by: writerCopy(state.by),
  };
}
/** Whether two states record the same write, field for field.
 * @param {SourceHistoryState} a
 * @param {SourceHistoryState} b
 * @returns {boolean}
 */
const sameState = (a, b) =>
  a.revision === b.revision &&
  a.name === b.name &&
  a.media_type === b.media_type &&
  a.asset_id === b.asset_id &&
  a.at === b.at &&
  JSON.stringify(a.by) === JSON.stringify(b.by);

/**
 * A stored history list as its states, oldest first, or undefined for a list
 * no host write produces: revisions strictly rise along it, and its last
 * state equals `present`, the entry's own name, revision, `current` and
 * `producer`, as a whole. The host builds each source write in the Page's
 * queue, so no two writes share a base and one write's state is never split
 * across fields; an entry that doesn't hold this reads as invalid_source
 * rather than as a state no writer stored.
 * @param {unknown} list
 * @param {SourceHistoryState} present
 * @returns {SourceHistoryState[] | undefined}
 */
function historyOf(list, present) {
  if (!Array.isArray(list) || !list.length) return undefined;
  /** @type {SourceHistoryState[]} */
  const states = [];
  for (const stored of list) {
    const state = stateOf(stored);
    if (!state) return undefined;
    const prev = states.at(-1);
    if (prev && Number(state.revision) <= Number(prev.revision)) return undefined;
    states.push(state);
  }
  const last = states.at(-1);
  return last && sameState(last, present) ? states : undefined;
}

/** One stored source as an agent reads it, or an invalid_source refusal for
 * a record no host write produces.
 * @param {string} id
 * @param {unknown} entry
 * @returns {SourceRecord}
 */
function project(id, entry) {
  const current = isMap(entry) ? entry.current : undefined;
  const producer = isMap(entry) ? entry.producer : undefined;
  if (
    !isMap(entry) ||
    !validSourceName(entry.name) ||
    !validRevision(entry.revision) ||
    !isMap(current) ||
    !validAssetId(current.asset_id) ||
    typeof current.media_type !== "string" ||
    !isMap(producer) ||
    typeof producer.kind !== "string" ||
    !validTime(producer.at) ||
    !validWriter(producer.by)
  )
    fail("invalid_source", "Malformed source record");
  const by = writerCopy(producer.by);
  const history = historyOf(entry.history, {
    revision: entry.revision,
    name: entry.name,
    media_type: current.media_type,
    asset_id: current.asset_id,
    at: producer.at,
    by,
  });
  if (!history) fail("invalid_source", "Malformed source history");
  return {
    source_id: id,
    name: entry.name,
    source_revision: entry.revision,
    asset_id: current.asset_id,
    media_type: current.media_type,
    producer: { kind: producer.kind, at: producer.at, by },
    history,
    // Each write raises the revision by one and appends one state, so a list
    // that kept every state holds exactly `revision` of them. Fewer means the
    // cap dropped older ones from the front.
    history_truncated: Number(entry.revision) > history.length,
  };
}

/** One source, with its producer and history. A malformed id is
 * invalid_source and an unknown one source_not_found. `doc` may be
 * undefined: a Page with no sources document holds no source.
 * @param {SourcesDoc | A.Doc<SourcesDoc> | null | undefined} doc
 * @param {unknown} sourceId
 * @returns {SourceRecord}
 */
export function readSource(doc, sourceId) {
  if (!validSourceId(sourceId)) fail("invalid_source", "Invalid source ID");
  const sources = sourceMap(doc);
  if (!Object.hasOwn(sources, sourceId) || sources[sourceId]?.deleted === true)
    fail("source_not_found", "No source with this ID on this Page");
  return project(sourceId, sources[sourceId]);
}

/** A retired source id's tombstone: `{ source_id, at, by }`, with `at` and
 * `by` null for a tombstone that holds no valid time and writer. Null for an
 * id that names an active source or none.
 * @param {SourcesDoc | A.Doc<SourcesDoc> | null | undefined} doc
 * @param {unknown} sourceId
 * @returns {DeletedSourceRecord | null}
 */
export function deletedSource(doc, sourceId) {
  const sources = sourceMap(doc);
  if (!validSourceId(sourceId) || !Object.hasOwn(sources, sourceId)) return null;
  const entry = sources[sourceId];
  if (entry?.deleted !== true) return null;
  return validTime(entry.at) && validWriter(entry.by)
    ? { source_id: sourceId, at: entry.at, by: writerCopy(entry.by) }
    : { source_id: sourceId, at: null, by: null };
}

/** Every source, ordered by id, without producers or history. Empty for a
 * Page with no sources document.
 * @param {SourcesDoc | A.Doc<SourcesDoc> | null | undefined} doc
 * @returns {SourceSummary[]}
 */
export function listSources(doc) {
  const sources = sourceMap(doc);
  return Object.keys(sources)
    .filter((id) => sources[id]?.deleted !== true)
    .sort()
    .map((id) => {
      const {
        producer: _producer,
        history: _history,
        history_truncated: _truncated,
        ...source
      } = project(id, sources[id]);
      return source;
    });
}

/** The UTF-8 bytes of a set_source operation's inline `text`.
 * @param {{ text: string }} op
 * @returns {Uint8Array}
 */
export const inlineTextBytes = (op) => new TextEncoder().encode(op.text);

/** The UTF-8 length of `text`, counted without encoding it, or -1 when it
 * holds a lone surrogate: a string TextEncoder would store as other bytes
 * (U+FFFD) than the ones the caller wrote.
 * @param {string} text
 * @returns {number}
 */
function utf8Length(text) {
  let bytes = 0;
  for (let i = 0; i < text.length; i++) {
    const unit = text.charCodeAt(i);
    if (unit < 0x80) bytes += 1;
    else if (unit < 0x800) bytes += 2;
    else if (unit >= 0xd800 && unit <= 0xdbff) {
      const next = text.charCodeAt(i + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return -1;
      bytes += 4;
      i++;
    } else if (unit >= 0xdc00 && unit <= 0xdfff) return -1;
    else bytes += 3;
  }
  return bytes;
}

/** The bytes `text` takes in a JSON request as JSON.stringify writes it,
 * quotes and escapes included: a control character takes six bytes, a quote,
 * backslash or newline two. A batch's inline text is capped in these bytes,
 * so a batch within INLINE_SOURCE_BATCH_MAX_BYTES fits the host's 1 MiB tool
 * request when it is sent as JSON.stringify writes it.
 * @param {string} text
 * @returns {number}
 */
export const inlineTextJsonBytes = (text) => utf8Length(JSON.stringify(text));

const UPLOAD_INSTEAD = "Upload a larger file with create_page_asset_upload and pass its asset_id.";

/** Refuse inline `text` that isn't a well-formed, non-empty string within
 * INLINE_SOURCE_MAX_BYTES of UTF-8, or a `media_type` set_source can't take
 * inline. The content checks an upload of the same bytes gets come when the
 * host stores them.
 * @param {Record<string, unknown>} op
 * @returns {void}
 */
function checkInlineText(op) {
  if (typeof op.text !== "string") fail("invalid_source", "text is the source's content, a string");
  if (typeof op.media_type !== "string" || !INLINE_SOURCE_MEDIA_TYPES.includes(op.media_type))
    fail(
      "invalid_source",
      `media_type with text is exactly one of ${INLINE_SOURCE_MEDIA_TYPES.join(", ")}, with no parameters. Upload other files with create_page_asset_upload.`,
    );
  if (!op.text) fail("invalid_source", "text is empty; a source holds at least one byte");
  const bytes = utf8Length(op.text);
  if (bytes < 0)
    fail(
      "invalid_source",
      "text holds a lone UTF-16 surrogate, which UTF-8 can't store as written. Send well-formed Unicode text.",
    );
  if (bytes > INLINE_SOURCE_MAX_BYTES)
    fail(
      "invalid_source",
      `text holds at most ${INLINE_SOURCE_MAX_BYTES} bytes of UTF-8. ${UPLOAD_INSTEAD}`,
    );
}

/** Refuse a batch whose inline text takes more than
 * INLINE_SOURCE_BATCH_MAX_BYTES as JSON (inlineTextJsonBytes). Operations
 * whose text isn't a string are left to validateSourceOperation. The gateway
 * checks this before it forwards a batch, so a batch the host would read past
 * its request limit is refused with this message, not a bare 413.
 * @param {unknown} operations
 * @returns {void}
 */
export function checkInlineBatchSize(operations) {
  if (!Array.isArray(operations)) return;
  let bytes = 0;
  for (const op of operations)
    if (isMap(op) && op.op === "set_source" && typeof op.text === "string")
      bytes += inlineTextJsonBytes(op.text);
  if (bytes > INLINE_SOURCE_BATCH_MAX_BYTES)
    fail(
      "invalid_source",
      `Inline text in one edit_page request takes at most ${INLINE_SOURCE_BATCH_MAX_BYTES} bytes as JSON, escapes included. Send fewer sources per request, or upload larger files with create_page_asset_upload and pass their asset_id.`,
    );
}

/** Refuse a source operation with an unknown or malformed field. A
 * set_source names its content by `asset_id`, or carries it as `text` with
 * its `media_type`.
 * @param {unknown} op
 * @returns {SourceOperation}
 */
export function validateSourceOperation(op) {
  if (!isMap(op) || (op.op !== "set_source" && op.op !== "delete_source"))
    fail("invalid_source", "Not a source operation");
  const fields = op.op === "delete_source" ? DELETE_FIELDS : FIELDS;
  const unknown = Object.keys(op).find((field) => !fields.includes(field));
  if (unknown) fail("invalid_source", `${op.op} does not take ${String(unknown).slice(0, 64)}`);
  if (!validSourceId(op.source_id))
    fail("invalid_source", `source_id must match ${SOURCE_ID_PATTERN}, not ${RESERVED_NAMED}`);
  if (op.op === "delete_source") {
    if (!validRevision(op.source_revision))
      fail("invalid_source", "delete_source requires the source_revision you read");
    return /** @type {DeleteSourceOperation} */ (op);
  }
  if (!validSourceName(op.name))
    fail("invalid_source", `name must be 1 to ${MAX_SOURCE_NAME} characters, not only spaces`);
  if (sourceNameHasControl(op.name))
    fail("invalid_source", "name can't hold control characters such as a newline or NUL");
  const inline = Object.hasOwn(op, "text");
  if (inline === Object.hasOwn(op, "asset_id"))
    fail(
      "invalid_source",
      inline
        ? "set_source takes asset_id or text, not both"
        : "set_source takes asset_id, or text with media_type",
    );
  if (inline) checkInlineText(op);
  else if (Object.hasOwn(op, "media_type"))
    fail("invalid_source", "media_type goes with text; an uploaded asset keeps its stored type");
  else if (!validAssetId(op.asset_id))
    fail(
      "invalid_source",
      "asset_id is 64 lowercase hex characters: the asset_id an upload returned",
    );
  if (!(op.source_revision === null || validRevision(op.source_revision)))
    fail(
      "invalid_source",
      "source_revision is the source's revision from read_page, or null to create the source",
    );
  return /** @type {SetSourceOperation} */ (op);
}

/** Validate a batch of set_source operations: each well-formed, no source
 * named twice, and inline text within INLINE_SOURCE_BATCH_MAX_BYTES as JSON.
 * Returns the asset ids the batch names by asset_id.
 * @param {unknown} operations
 * @returns {string[]}
 */
export function validateSourceBatch(operations) {
  if (!Array.isArray(operations) || !operations.length)
    fail("invalid_source", "Provide at least one set_source operation");
  /** @type {Set<string>} */
  const ids = new Set();
  /** @type {SourceOperation[]} */
  const validated = [];
  for (const op of operations) {
    const valid = validateSourceOperation(op);
    if (ids.has(valid.source_id))
      fail("invalid_source", "A batch cannot change the same source twice");
    ids.add(valid.source_id);
    validated.push(valid);
  }
  checkInlineBatchSize(validated);
  return [
    ...new Set(
      validated
        .filter(
          (op) =>
            op.op === "set_source" &&
            Object.hasOwn(op, "asset_id") &&
            typeof op.asset_id === "string",
        )
        .map((op) => /** @type {string} */ (/** @type {SetSourceOperation} */ (op).asset_id)),
    ),
  ];
}

/**
 * Apply a validated batch of set_source operations inside one host change.
 * `mediaTypes` maps each named asset id to the media type its stored record
 * holds; `by` is the writer (author.mjs authorOf), stored within
 * WRITER_LIMITS (boundedWriter), and `at` the host's time
 * for the batch, read once when the caller gives none. Each operation checks
 * the revision its caller saw (null creates), then mints the next revision
 * and appends the new state to the source's history. Returns the receipt's
 * per-operation edits.
 * @param {SourcesDoc} doc
 * @param {readonly SourceOperation[]} operations
 * @param {{ mediaTypes: ReadonlyMap<string, string>; by: StoredAuthor; at?: string }} options
 * @returns {SourceEditReceipt[]}
 */
export function setSources(
  doc,
  operations,
  { mediaTypes, by: writer, at = new Date().toISOString() },
) {
  const by = boundedWriter(writer);
  if (!validWriter(by) || !validTime(at)) throw Error("A source write needs its writer and time");
  const previousOf = checkSources(doc, operations);
  if (!isMap(doc.sources)) doc.sources = {};
  const sources = doc.sources;
  return operations.map((op, index) => {
    const id = op.source_id;
    const previous = previousOf[index];
    if (op.op === "delete_source") {
      // Retire the ID rather than letting a later create reuse revision 1.
      sources[id] = { deleted: true, at, by: writerCopy(by) };
      return { op: "delete_source", source_id: id };
    }
    const assetId = op.asset_id;
    const mediaType = assetId !== undefined ? mediaTypes.get(assetId) : undefined;
    if (typeof mediaType !== "string" || typeof assetId !== "string")
      throw Error("A source's asset has no checked media type");
    const revision = String(previous ? Number(previous.source_revision) + 1 : 1);
    const name = op.name.trim();
    const current = { media_type: mediaType, asset_id: assetId };
    const producer = { kind: "upload", at, by: writerCopy(by) };
    const state = { revision, name, ...current, at, by: writerCopy(by) };
    if (!previous) sources[id] = { name, revision, current, producer, history: [state] };
    else {
      const entry = sources[id];
      if (entry.name !== name) entry.name = name;
      entry.revision = revision;
      if (previous.asset_id !== current.asset_id || previous.media_type !== current.media_type)
        entry.current = current;
      entry.producer = producer;
      const history = /** @type {SourceHistoryState[]} */ (entry.history);
      history.push(state);
      const excess = history.length - SOURCE_HISTORY_LIMIT;
      if (excess > 0) history.splice(0, excess);
    }
    return { op: "set_source", source_id: id, source_revision: revision };
  });
}

/**
 * Every refusal setSources can give a batch, checked against `doc` without
 * writing: the batch's shape, the Page's source cap, and each operation's
 * source_revision against the source it names. `doc` may be a sources
 * document's genesis, for a Page that has none yet. Returns each operation's
 * current source, or null for one it creates.
 * @param {SourcesDoc | A.Doc<SourcesDoc> | null | undefined} doc
 * @param {unknown} operations
 * @returns {(SourceRecord | null)[]}
 */
export function checkSources(doc, operations) {
  validateSourceBatch(operations);
  const ops = /** @type {SourceOperation[]} */ (operations);
  const sources = sourceMap(doc);
  const created = ops.filter(
    (op) => op.op === "set_source" && !Object.hasOwn(sources, op.source_id),
  ).length;
  const removed = ops.filter((op) => op.op === "delete_source").length;
  if (created && Object.keys(sources).length + created > MAX_SOURCE_IDS)
    fail(
      "invalid_source",
      `A Page holds up to ${MAX_SOURCE_IDS} source IDs, including deleted sources`,
    );
  if (
    created &&
    Object.values(sources).filter((entry) => entry?.deleted !== true).length + created - removed >
      MAX_SOURCES
  )
    fail("invalid_source", `A Page holds up to ${MAX_SOURCES} sources`);
  return ops.map((op) => {
    const id = op.source_id;
    if (sources[id]?.deleted === true)
      fail("source_not_found", "This source was deleted; create a source with a new ID", {
        source_id: id,
      });
    const previous = Object.hasOwn(sources, id) ? project(id, sources[id]) : null;
    if (!previous && op.source_revision !== null)
      fail(
        "source_not_found",
        "No source with this ID on this Page; pass source_revision null to create it",
        {
          source_id: id,
          source_revision: null,
        },
      );
    if (previous && op.source_revision !== previous.source_revision)
      fail(
        "stale_source",
        op.source_revision === null
          ? "This source exists; pass its source_revision to change it"
          : "This source changed since it was read; read it again",
        { source_id: id, source_revision: previous.source_revision },
      );
    if (previous && !validRevision(String(Number(previous.source_revision) + 1)))
      fail("invalid_source", "This source's revisions are exhausted");
    return previous;
  });
}
