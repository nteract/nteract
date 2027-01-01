import * as A from "@automerge/automerge/slim";
import { ACTOR_ID_LIMIT, WRITER_LIMITS, boundedWriter } from "./author.ts";
import { validAssetId } from "../shared/image-assets.ts";
import { isPageId, isProjectId } from "../shared/routes.ts";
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
} from "../shared/sources.ts";
import {
  DeriveInvalid,
  MAX_DERIVED_PER_SOURCE,
  checkDerive,
  storedDerivation,
  type DeriveDefinition,
  type DeriveProblem,
  type SourceDerivation,
} from "./derived-source.ts";

export { MAX_SOURCE_NAME, MAX_SOURCES, MAX_SOURCE_IDS };

export type SourcesDoc = import("../types/pages.d.ts").SourcesDoc;
export type StoredAuthor = import("./author.ts").StoredAuthor;
export type SourceErrorCode = keyof typeof STATUS;
export type SourceUpstreamStored = {
  from: string;
  source_id: string;
  revision: string;
  asset_id: string;
};
export type SourceUpstream = SourceUpstreamStored & {
  modified: boolean;
};
export type SourceFromRef = {
  project_id?: string;
  page_id?: string;
  source_id: string;
  revision?: string;
};
export type ResolvedSourceCopy = {
  asset_id: string;
  name: string;
  upstream: SourceUpstreamStored;
};
export type SourceHistoryState = {
  revision: string;
  name: string;
  media_type: string;
  asset_id: string;
  at: string;
  by: StoredAuthor;
};
export type SourceSummary = {
  source_id: string;
  name: string;
  source_revision: string;
  asset_id: string;
  media_type: string;
  upstream?: SourceUpstream;
  /** Set for a source the host computes from another (derived-source.ts).
   * With a `problem`, `asset_id` is the last good result, not a current one. */
  derive?: Pick<SourceDerivation, "from" | "input_revision" | "problem">;
};
export type SourceRecord = SourceSummary & {
  derive?: SourceDerivation;
  producer: { kind: string; at: string; by: StoredAuthor };
  history: SourceHistoryState[];
  history_truncated: boolean;
};
export type DeletedSourceRecord = {
  source_id: string;
  at: string | null;
  by: StoredAuthor | null;
};
export type SetSourceOperation = {
  op: "set_source";
  source_id: string;
  name?: string;
  asset_id?: string;
  text?: string;
  media_type?: string;
  source_from?: SourceFromRef;
  derive?: DeriveDefinition;
  replace_modified?: boolean;
  source_revision?: string | null;
};
/** A derived source a batch leaves to compute: its definition, the input as
 * the batch leaves it (null once deleted), and whether this batch defined it. */
export type PendingDerivation = {
  source_id: string;
  definition: DeriveDefinition;
  input: { asset_id: string; media_type: string; revision: string } | null;
  defined: boolean;
};
/** What the host computed for one: a stored asset, or why there is none. */
export type ComputedDerivation = PendingDerivation & {
  result: { asset_id: string; media_type: string } | { problem: DeriveProblem };
};
/** A derived source a write recomputed, on the receipt of the input's edit. */
export type DerivedReceipt = {
  source_id: string;
  source_revision: string;
  problem?: DeriveProblem;
};
export type DeleteSourceOperation = {
  op: "delete_source";
  source_id: string;
  source_revision: string;
};
export type SourceOperation = SetSourceOperation | DeleteSourceOperation;
export type SourceEditReceipt =
  | {
      op: "set_source";
      source_id: string;
      source_revision: string;
      upstream?: SourceUpstreamStored;
      derived?: DerivedReceipt[];
    }
  | { op: "delete_source"; source_id: string; derived?: DerivedReceipt[] };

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
 *         kind: "upload" | "derive",
 *         at: string,              // ISO 8601, the host's clock when it wrote
 *         by: { principal, displayName, driver, agent?: { name?, model? } },
 *       },
 *       upstream?: {               // optional provenance stamped by set_source source_from
 *         from: string,            // upstream Project ID (prj_…) or Page UUID
 *         source_id: string,       // upstream source_id at copy time
 *         revision: string,        // upstream source_revision at copy time
 *         asset_id: string,        // copied asset_id; reads derive modified = current.asset_id !== upstream.asset_id
 *       },
 *       derivation?: {             // a derived source (derived-source.ts)
 *         definition: string,      // JSON; `from` names the input source
 *         input_revision: string,  // the input's revision when last computed
 *         problem?: { code, message },  // that input gave no result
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
 * writer in a comment author's shape (author.ts), the account the host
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
 * A derived source's `current` is a computed Parquet asset, stored like an
 * upload, so its history pins and its reads work as any source's do. The
 * write that changes an input also writes the new result of each source
 * derived from it, in the same change: no reader sees one without the other.
 * An input that gives no result sets `problem` and leaves `current` at the
 * last good result, which no unpinned read shows.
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
const FIELDS = [
  "op",
  "source_id",
  "name",
  "asset_id",
  "text",
  "media_type",
  "source_from",
  "derive",
  "replace_modified",
  "source_revision",
];
const DELETE_FIELDS = ["op", "source_id", "source_revision"];
const SOURCE_FROM_FIELDS = ["project_id", "page_id", "source_id", "revision"];

const STATUS = {
  invalid_source: 400,
  source_not_found: 404,
  stale_source: 409,
  modified_source: 409,
};

function fail(code: SourceErrorCode, message: string, details?: Record<string, unknown>): never {
  throw Object.assign(Error(message), { status: STATUS[code], code, ...(details && { details }) });
}

const isMap = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);

const validRevision = (value: unknown): value is string =>
  typeof value === "string" && REVISION.test(value) && Number.isSafeInteger(Number(value));
/**
 * Whether `id` is a well-formed source id.
 */
export const validSourceId = (id: unknown): id is string =>
  typeof id === "string" && SOURCE_ID.test(id) && !RESERVED.has(id);
// The reserved ids an agent could otherwise write: the rest fail the pattern.
const RESERVED_NAMED = [...RESERVED].filter((id) => SOURCE_ID.test(id)).join(" or ");

/**
 * Hex of 16 bytes: the genesis actor for a sources document.
 */
function genesisActor(uuid: string): string {
  const hex = String(uuid).replaceAll("-", "").toLowerCase();
  if (!/^[0-9a-f]{32}$/.test(hex)) throw Error("Invalid sources document id");
  return hex;
}

/**
 * The sources document's first change. A pure function of the document's
 * id, so writing it twice stores the same change: a host that stored the
 * document and crashed before recording it in the Page record imports the
 * identical genesis again. Nothing else writes with this actor.
 */
export function sourcesGenesis(uuid: string): A.Doc<SourcesDoc> {
  return A.change(
    A.init({ actor: genesisActor(uuid) }) as A.Doc<SourcesDoc>,
    { time: 0, message: "sources document" },
    (doc) => {
      doc.sources = {};
    },
  );
}

/**
 * The source map of a sources document, or an empty object.
 */
const sourceMap = (
  doc: SourcesDoc | A.Doc<SourcesDoc> | null | undefined,
): Record<string, Record<string, unknown>> =>
  isMap(doc?.sources) ? (doc.sources as Record<string, Record<string, unknown>>) : {};

const AUTHOR_FIELDS = ["principal", "displayName", "driver", "actor", "agent"];
const AGENT_FIELDS = ["name", "model"];

const validTime = (value: unknown): value is string =>
  typeof value === "string" && value.length <= 64 && !Number.isNaN(Date.parse(value));
// A writer's labels are stored within WRITER_LIMITS (model/author.ts). Each
// of a source's 50 history states repeats its writer, so the limits keep a
// single-source read inside read_page's default byte budget.
export { WRITER_LIMITS };

const within = (value: unknown, max: number): value is string =>
  typeof value === "string" && value.length <= max;
/**
 * Whether `by` is a writer author.ts builds, within WRITER_LIMITS.
 */
const validWriter = (by: unknown): by is StoredAuthor =>
  isMap(by) &&
  Object.keys(by).every((key) => AUTHOR_FIELDS.includes(key)) &&
  typeof by.principal === "string" &&
  within(by.displayName, WRITER_LIMITS.displayName) &&
  within(by.driver, WRITER_LIMITS.driver) &&
  (by.actor === undefined ||
    (isMap(by.actor) &&
      Object.keys(by.actor).length === 1 &&
      typeof by.actor.id === "string" &&
      by.actor.id.length > 0 &&
      by.actor.id.length <= ACTOR_ID_LIMIT)) &&
  (by.agent === undefined ||
    (isMap(by.agent) &&
      Object.keys(by.agent).every((key) => AGENT_FIELDS.includes(key)) &&
      (by.agent.name === undefined || within(by.agent.name, WRITER_LIMITS.agentName)) &&
      (by.agent.model === undefined || within(by.agent.model, WRITER_LIMITS.agentModel))));

/**
 * A plain copy of a stored writer.
 */
const writerCopy = (by: StoredAuthor): StoredAuthor => ({
  principal: by.principal,
  displayName: by.displayName,
  driver: by.driver,
  ...(by.actor && { actor: { id: by.actor.id } }),
  ...(by.agent && { agent: { ...by.agent } }),
});

/** How many states a source's `history` list holds: the newest. */
export const SOURCE_HISTORY_LIMIT = 50;

const STATE_FIELDS = ["revision", "name", "media_type", "asset_id", "at", "by"];
/**
 * A history state as a plain object, or undefined for one no host write
 * stores.
 */
function stateOf(state: unknown): SourceHistoryState | undefined {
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
/**
 * Whether two states record the same write, field for field.
 */
const sameState = (a: SourceHistoryState, b: SourceHistoryState): boolean =>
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
 */
function historyOf(list: unknown, present: SourceHistoryState): SourceHistoryState[] | undefined {
  if (!Array.isArray(list) || !list.length) return undefined;

  const states: SourceHistoryState[] = [];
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

const validUpstreamFrom = (value: unknown): value is string =>
  isPageId(value) || isProjectId(value);

function storedUpstreamOf(value: unknown): SourceUpstreamStored | undefined {
  // Validate required keys and ignore unknown additive keys so older readers
  // keep opening documents written by newer hosts.
  if (
    !isMap(value) ||
    !validUpstreamFrom(value.from) ||
    !validSourceId(value.source_id) ||
    !validRevision(value.revision) ||
    !validAssetId(value.asset_id)
  )
    return undefined;
  return {
    from: value.from,
    source_id: value.source_id,
    revision: value.revision,
    asset_id: value.asset_id,
  };
}

/**
 * Validate `source_from` on a `set_source` operation.
 */
export function checkSourceFrom(value: unknown): SourceFromRef {
  if (!isMap(value))
    fail(
      "invalid_source",
      "source_from must be an object with project_id or page_id, source_id, and optional revision",
    );
  const unknown = Object.keys(value).find((key) => !SOURCE_FROM_FIELDS.includes(key));
  if (unknown) fail("invalid_source", `source_from does not take ${unknown.slice(0, 64)}`);
  const hasProject = Object.hasOwn(value, "project_id") && value.project_id !== undefined;
  const hasPage = Object.hasOwn(value, "page_id") && value.page_id !== undefined;
  if (hasProject === hasPage)
    fail("invalid_source", "source_from takes project_id or page_id, never both");
  if (hasProject && !isProjectId(value.project_id))
    fail("invalid_source", "source_from.project_id must be a valid Project ID (prj_…)");
  if (hasPage && !isPageId(value.page_id))
    fail("invalid_source", "source_from.page_id must be a valid Page ID");
  if (!validSourceId(value.source_id))
    fail(
      "invalid_source",
      `source_from.source_id must match ${SOURCE_ID_PATTERN} (lowercase letters, digits, _ or -; no dots or spaces), not ${RESERVED_NAMED}`,
    );
  if (value.revision !== undefined && !validRevision(value.revision))
    fail("invalid_source", "source_from.revision must be a valid source_revision");
  return {
    ...(hasProject
      ? { project_id: value.project_id as string }
      : { page_id: value.page_id as string }),
    source_id: value.source_id,
    ...(value.revision !== undefined && { revision: value.revision }),
  };
}

/**
 * A source's derivation, if it is derived now. A build from before derived
 * sources can write this document during a rollback. It knows neither field,
 * so it can replace a derived source with an upload and leave the derivation
 * behind, or change an input and compute nothing. The producer tells the
 * first apart, and the input's revision the second.
 */
function currentDerivation(
  entry: Record<string, unknown>,
  sources: Record<string, unknown>,
): SourceDerivation | undefined {
  if (!isMap(entry.producer) || entry.producer.kind !== "derive") return undefined;
  const derive = storedDerivation(entry.derivation);
  if (!derive || derive.problem) return derive;
  const input = Object.hasOwn(sources, derive.from) ? sources[derive.from] : undefined;
  if (isMap(input) && input.revision === derive.input_revision) return derive;
  return {
    ...derive,
    problem: {
      code: "unreadable_input",
      message: `Its input "${derive.from}" changed and this source wasn't computed again. Set the input again to compute it.`,
    },
  };
}

/**
 * One stored source as an agent reads it, or an invalid_source refusal for
 * a record no host write produces.
 */
function project(id: string, sources: Record<string, unknown>): SourceRecord {
  const entry = sources[id];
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
  let upstream: SourceUpstream | undefined;
  if (entry.upstream !== undefined) {
    // Provenance is advisory; omit a malformed record rather than breaking source reads.
    const stored = storedUpstreamOf(entry.upstream);
    if (stored) upstream = { ...stored, modified: current.asset_id !== stored.asset_id };
  }
  const derive = currentDerivation(entry, sources);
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
    ...(upstream && { upstream }),
    ...(derive && { derive }),
    producer: { kind: producer.kind, at: producer.at, by },
    history,
    // Each write raises the revision by one and appends one state, so a list
    // that kept every state holds exactly `revision` of them. Fewer means the
    // cap dropped older ones from the front.
    history_truncated: Number(entry.revision) > history.length,
  };
}

/**
 * One source, with its producer and history. A malformed id is
 * invalid_source and an unknown one source_not_found. `doc` may be
 * undefined: a Page with no sources document holds no source.
 */
export function readSource(
  doc: SourcesDoc | A.Doc<SourcesDoc> | null | undefined,
  sourceId: unknown,
): SourceRecord {
  if (!validSourceId(sourceId)) fail("invalid_source", "Invalid source ID");
  const sources = sourceMap(doc);
  if (!Object.hasOwn(sources, sourceId) || sources[sourceId]?.deleted === true)
    fail("source_not_found", "No source with this ID on this Page");
  return project(sourceId, sources);
}

/**
 * A retired source id's tombstone: `{ source_id, at, by }`, with `at` and
 * `by` null for a tombstone that holds no valid time and writer. Null for an
 * id that names an active source or none.
 */
export function deletedSource(
  doc: SourcesDoc | A.Doc<SourcesDoc> | null | undefined,
  sourceId: unknown,
): DeletedSourceRecord | null {
  const sources = sourceMap(doc);
  if (!validSourceId(sourceId) || !Object.hasOwn(sources, sourceId)) return null;
  const entry = sources[sourceId];
  if (entry?.deleted !== true) return null;
  return validTime(entry.at) && validWriter(entry.by)
    ? { source_id: sourceId, at: entry.at, by: writerCopy(entry.by) }
    : { source_id: sourceId, at: null, by: null };
}

/**
 * Every source, ordered by id, without producers or history. A derived
 * source names its input and any problem, not its whole definition. Empty for
 * a Page with no sources document.
 */
export function listSources(
  doc: SourcesDoc | A.Doc<SourcesDoc> | null | undefined,
): SourceSummary[] {
  const sources = sourceMap(doc);
  return Object.keys(sources)
    .filter((id) => sources[id]?.deleted !== true)
    .sort()
    .map((id) => {
      const {
        producer: _producer,
        history: _history,
        history_truncated: _truncated,
        derive,
        ...source
      } = project(id, sources);
      if (!derive) return source;
      const { from, input_revision, problem } = derive;
      return { ...source, derive: { from, input_revision, ...(problem && { problem }) } };
    });
}

/**
 * The UTF-8 bytes of a set_source operation's inline `text`.
 */
export const inlineTextBytes = (op: { text: string }): Uint8Array =>
  new TextEncoder().encode(op.text);

/**
 * The UTF-8 length of `text`, counted without encoding it, or -1 when it
 * holds a lone surrogate: a string TextEncoder would store as other bytes
 * (U+FFFD) than the ones the caller wrote.
 */
function utf8Length(text: string): number {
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

/**
 * The bytes `text` takes in a JSON request as JSON.stringify writes it,
 * quotes and escapes included: a control character takes six bytes, a quote,
 * backslash or newline two. A batch's inline text is capped in these bytes,
 * so a batch within INLINE_SOURCE_BATCH_MAX_BYTES fits the host's 1 MiB tool
 * request when it is sent as JSON.stringify writes it.
 */
export const inlineTextJsonBytes = (text: string): number => utf8Length(JSON.stringify(text));

const UPLOAD_INSTEAD = "Upload a larger file with create_page_asset_upload and pass its asset_id.";

/**
 * Refuse inline `text` that isn't a well-formed, non-empty string within
 * INLINE_SOURCE_MAX_BYTES of UTF-8, or a `media_type` set_source can't take
 * inline. The content checks an upload of the same bytes gets come when the
 * host stores them.
 */
function checkInlineText(op: Record<string, unknown>): void {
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

/**
 * Refuse a batch whose inline text takes more than
 * INLINE_SOURCE_BATCH_MAX_BYTES as JSON (inlineTextJsonBytes). Operations
 * whose text isn't a string are left to validateSourceOperation. The gateway
 * checks this before it forwards a batch, so a batch the host would read past
 * its request limit is refused with this message, not a bare 413.
 */
export function checkInlineBatchSize(operations: unknown): void {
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

/**
 * Refuse a source operation with an unknown or malformed field. A
 * set_source names its content by `asset_id`, or carries it as `text` with
 * its `media_type`.
 */
export function validateSourceOperation(op: unknown): SourceOperation {
  if (!isMap(op) || (op.op !== "set_source" && op.op !== "delete_source"))
    fail("invalid_source", "Not a source operation");
  const fields = op.op === "delete_source" ? DELETE_FIELDS : FIELDS;
  const unknowns = Object.keys(op).filter((field) => !fields.includes(field));
  if (unknowns.length > 0) {
    if (op.op === "set_source") {
      if (unknowns.length === 1 && unknowns[0] === "type")
        fail(
          "invalid_source",
          "set_source uses media_type (e.g. text/csv, text/javascript), not type",
        );
      if (unknowns.length === 1 && unknowns[0] === "title")
        fail("invalid_source", "set_source uses name, not title");
      if (unknowns.length > 1)
        fail(
          "invalid_source",
          `set_source does not take ${unknowns
            .slice(0, 6)
            .map((k) => String(k).slice(0, 64))
            .join(
              ", ",
            )}; only pass op, source_id, name?, source_revision?, and either text + media_type or asset_id`,
        );
    }
    fail("invalid_source", `${op.op} does not take ${String(unknowns[0]).slice(0, 64)}`);
  }
  if (!validSourceId(op.source_id))
    fail(
      "invalid_source",
      `source_id must match ${SOURCE_ID_PATTERN} (lowercase letters, digits, _ or -; no dots or spaces), not ${RESERVED_NAMED}`,
    );
  if (op.op === "delete_source") {
    if (!validRevision(op.source_revision))
      fail("invalid_source", "delete_source requires the source_revision you read");
    return op as DeleteSourceOperation;
  }
  if (op.name !== undefined) {
    if (!validSourceName(op.name))
      fail("invalid_source", `name must be 1 to ${MAX_SOURCE_NAME} characters, not only spaces`);
    if (sourceNameHasControl(op.name))
      fail("invalid_source", "name can't hold control characters such as a newline or NUL");
  }
  let derive: DeriveDefinition | undefined;
  const inline = Object.hasOwn(op, "text");
  const byAsset = Object.hasOwn(op, "asset_id");
  const bySource = Object.hasOwn(op, "source_from");
  const byDerive = Object.hasOwn(op, "derive");
  const modes = Number(inline) + Number(byAsset) + Number(bySource) + Number(byDerive);
  if (modes !== 1) {
    if (modes === 0) fail("invalid_source", "set_source takes asset_id, or text with media_type");
    if (byDerive)
      fail("invalid_source", "derive cannot be combined with asset_id, text or source_from");
    if (bySource) fail("invalid_source", "source_from cannot be combined with asset_id or text");
    fail("invalid_source", "set_source takes asset_id or text, not both");
  }
  if (inline) checkInlineText(op);
  else if (Object.hasOwn(op, "media_type"))
    fail("invalid_source", "media_type goes with text; an uploaded asset keeps its stored type");
  else if (bySource) checkSourceFrom(op.source_from);
  else if (byDerive) {
    try {
      derive = checkDerive(op.derive);
    } catch (error) {
      if (!(error instanceof DeriveInvalid)) throw error;
      fail("invalid_source", error.message);
    }
  } else if (!validAssetId(op.asset_id))
    fail(
      "invalid_source",
      "asset_id is 64 lowercase hex characters: the asset_id an upload returned",
    );
  if (Object.hasOwn(op, "replace_modified")) {
    if (!bySource) fail("invalid_source", "replace_modified goes with source_from");
    if (typeof op.replace_modified !== "boolean")
      fail("invalid_source", "replace_modified must be a boolean");
  }
  if (
    !(
      op.source_revision === undefined ||
      op.source_revision === null ||
      validRevision(op.source_revision)
    )
  )
    fail(
      "invalid_source",
      "source_revision is the source's revision from read_page, or null (or omit) to create the source",
    );
  return { ...op, ...(derive && { derive }) } as SetSourceOperation;
}

/**
 * Validate a batch of set_source operations: each well-formed, no source
 * named twice, and inline text within INLINE_SOURCE_BATCH_MAX_BYTES as JSON.
 * Returns the validated operations.
 */
export function validatedSourceBatch(operations: unknown): {
  operations: SourceOperation[];
  assetIds: string[];
} {
  if (!Array.isArray(operations) || !operations.length)
    fail("invalid_source", "Provide at least one set_source operation");

  const ids: Set<string> = new Set();

  const validated: SourceOperation[] = [];
  for (const op of operations) {
    const valid = validateSourceOperation(op);
    if (ids.has(valid.source_id))
      fail("invalid_source", "A batch cannot change the same source twice");
    ids.add(valid.source_id);
    validated.push(valid);
  }
  checkInlineBatchSize(validated);
  const assetIds = new Set(
    validated.flatMap((op) =>
      op.op === "set_source" && Object.hasOwn(op, "asset_id") && typeof op.asset_id === "string"
        ? [op.asset_id]
        : [],
    ),
  );
  return { operations: validated, assetIds: [...assetIds] };
}

/**
 * Asset IDs named by a valid source batch.
 */
export function validateSourceBatch(operations: unknown): string[] {
  return validatedSourceBatch(operations).assetIds;
}

/**
 * Apply a validated batch of set_source operations inside one host change.
 * `mediaTypes` maps each named asset id to the media type its stored record
 * holds; `by` is the writer (author.ts authorOf), stored within
 * WRITER_LIMITS (boundedWriter), and `at` the host's time
 * for the batch, read once when the caller gives none. Each operation checks
 * the revision its caller saw (null creates), then mints the next revision
 * and appends the new state to the source's history. Returns the receipt's
 * per-operation edits.
 */
export function setSources(
  doc: SourcesDoc,
  batch: unknown,
  {
    mediaTypes,
    by: writer,
    at = new Date().toISOString(),
    resolvedCopies,
    derived = [],
  }: {
    mediaTypes: ReadonlyMap<string, string>;
    by: StoredAuthor;
    at?: string;
    resolvedCopies?: ReadonlyMap<string, ResolvedSourceCopy>;
    derived?: readonly ComputedDerivation[];
  },
): SourceEditReceipt[] {
  const by = boundedWriter(writer);
  if (!validWriter(by) || !validTime(at)) throw Error("A source write needs its writer and time");
  const { operations } = validatedSourceBatch(batch);
  const previousOf = checkValidatedSources(doc, operations);
  const named = (op: SetSourceOperation) => {
    const assetId = resolvedCopies?.get(op.source_id)?.asset_id ?? op.asset_id;
    const mediaType = assetId === undefined ? undefined : mediaTypes.get(assetId);
    if (assetId === undefined || mediaType === undefined)
      throw Error("A source's asset has no checked media type");
    return { asset_id: assetId, media_type: mediaType };
  };
  // `derived` was computed before this change. The Page queue keeps another
  // source write from landing in between; this holds the rule without it.
  const planOf = (items: readonly PendingDerivation[]) =>
    JSON.stringify(
      items.map(({ source_id, definition, input, defined }) => [
        source_id,
        definition,
        input && [input.asset_id, input.media_type, input.revision],
        defined,
      ]),
    );
  if (planOf(pendingDerivations(doc, operations, named)) !== planOf(derived))
    fail("stale_source", "This Page's sources changed while this write was computed. Try again.");
  if (!isMap(doc.sources)) doc.sources = {};
  const sources = doc.sources;
  /** Give source `id` its next revision, naming `current`. */
  const write = (
    id: string,
    previous: SourceSummary | null,
    current: { media_type: string; asset_id: string },
    {
      name,
      kind,
      upstream,
      derivation,
    }: {
      name: string;
      kind: "upload" | "derive";
      upstream?: SourceUpstreamStored;
      derivation?: ReturnType<typeof derivationOf>;
    },
  ): string => {
    const revision = String(previous ? Number(previous.source_revision) + 1 : 1);
    const producer = { kind, at, by: writerCopy(by) };
    const state = { revision, name, ...current, at, by: writerCopy(by) };
    if (!previous) {
      sources[id] = {
        name,
        revision,
        current,
        producer,
        ...(upstream && { upstream }),
        ...(derivation && { derivation }),
        history: [state],
      };
      return revision;
    }
    const entry = sources[id];
    if (entry.name !== name) entry.name = name;
    entry.revision = revision;
    if (previous.asset_id !== current.asset_id || previous.media_type !== current.media_type)
      entry.current = current;
    if (upstream) entry.upstream = upstream;
    // The latest write decides how the source gets its content: an upload
    // ends a derivation, and a derivation ends the copy's provenance.
    if (derivation) {
      entry.derivation = derivation;
      if (entry.upstream !== undefined) delete entry.upstream;
    } else if (entry.derivation !== undefined) delete entry.derivation;
    entry.producer = producer;
    const history = entry.history as SourceHistoryState[];
    history.push(state);
    const excess = history.length - SOURCE_HISTORY_LIMIT;
    if (excess > 0) history.splice(0, excess);
    return revision;
  };
  const receipts = operations.map((op, index): SourceEditReceipt => {
    const id = op.source_id;
    const previous = previousOf[index];
    if (op.op === "delete_source") {
      // Retire the ID rather than letting a later create reuse revision 1.
      sources[id] = { deleted: true, at, by: writerCopy(by) };
      return { op: "delete_source", source_id: id };
    }
    if (op.derive) {
      const computed = derived.find((item) => item.source_id === id);
      if (!computed || "problem" in computed.result)
        throw Error("A derived source has no computed result");
      const { asset_id, media_type } = computed.result;
      return {
        op: "set_source",
        source_id: id,
        source_revision: write(
          id,
          previous,
          { media_type, asset_id },
          {
            name: (op.name ?? previous?.name ?? id).trim(),
            kind: "derive",
            derivation: derivationOf(computed),
          },
        ),
      };
    }
    const copied = op.source_from ? resolvedCopies?.get(id) : undefined;
    if (op.source_from && !copied) throw Error("A copied source has no resolved upstream record");
    const upstream = copied ? storedUpstreamOf(copied.upstream) : undefined;
    if (copied && !upstream) throw Error("A copied source has a malformed upstream record");
    const assetId = copied ? copied.asset_id : op.asset_id;
    const mediaType = assetId !== undefined ? mediaTypes.get(assetId) : undefined;
    if (typeof mediaType !== "string" || typeof assetId !== "string")
      throw Error("A source's asset has no checked media type");
    const revision = write(
      id,
      previous,
      { media_type: mediaType, asset_id: assetId },
      {
        name: (op.name ?? previous?.name ?? copied?.name ?? id).trim(),
        kind: "upload",
        ...(upstream && { upstream }),
      },
    );
    return {
      op: "set_source",
      source_id: id,
      source_revision: revision,
      ...(upstream && { upstream: { ...upstream } }),
    };
  });
  // Then each source derived from one this batch changed.
  for (const computed of derived) {
    if (computed.defined) continue;
    const { source_id: id, result, definition } = computed;
    const previous = project(id, sources);
    const derivation = derivationOf(computed);
    // The same result is not a new revision, so nothing that reads it redraws.
    const unchanged = "problem" in result || result.asset_id === previous.asset_id;
    if (unchanged) sources[id].derivation = derivation;
    const revision = unchanged
      ? previous.source_revision
      : write(
          id,
          previous,
          { media_type: result.media_type, asset_id: result.asset_id },
          { name: previous.name, kind: "derive", derivation },
        );
    const receipt = receipts.find((item) => item.source_id === definition.from);
    if (receipt)
      (receipt.derived ??= []).push({
        source_id: id,
        source_revision: revision,
        ...("problem" in result && { problem: { ...result.problem } }),
      });
  }
  return receipts;
}

/** What a computed source stores about how it was computed. */
function derivationOf({ definition, input, result }: ComputedDerivation) {
  return {
    definition: JSON.stringify(definition),
    // A deleted input has no revision to name.
    input_revision: input?.revision ?? "0",
    ...("problem" in result && { problem: { ...result.problem } }),
  };
}

/**
 * The derived sources a valid batch leaves to compute, given the sources it
 * applies to: each one it defines, and each one whose input it changes or
 * deletes. `assetOf` gives a set_source operation's stored asset, so the plan
 * reads the input as the batch leaves it.
 */
export function pendingDerivations(
  doc: SourcesDoc | A.Doc<SourcesDoc> | null | undefined,
  operations: readonly SourceOperation[],
  assetOf: (op: SetSourceOperation) => { asset_id: string; media_type: string },
): PendingDerivation[] {
  const byId = new Map(operations.map((op) => [op.source_id, op]));
  const sources = sourceMap(doc);
  const inputOf = (id: string): PendingDerivation["input"] => {
    const op = byId.get(id);
    if (op?.op === "delete_source") return null;
    const previous = readable(sources, id);
    if (op)
      return {
        ...assetOf(op),
        revision: String(previous ? Number(previous.source_revision) + 1 : 1),
      };
    return (
      previous && {
        asset_id: previous.asset_id,
        media_type: previous.media_type,
        revision: previous.source_revision,
      }
    );
  };
  return [
    ...operations.flatMap((op) =>
      op.op === "set_source" && op.derive
        ? [
            {
              source_id: op.source_id,
              definition: op.derive,
              input: inputOf(op.derive.from),
              defined: true,
            },
          ]
        : [],
    ),
    ...Object.keys(sources)
      .sort()
      .flatMap((id) => {
        const derive = byId.has(id) ? undefined : readable(sources, id)?.derive;
        if (!derive || !byId.has(derive.from)) return [];
        const { input_revision: _revision, problem: _problem, ...definition } = derive;
        return [{ source_id: id, definition, input: inputOf(derive.from), defined: false }];
      }),
  ];
}

/** A stored source, or null for one that is absent, deleted or malformed. */
function readable(
  sources: Record<string, Record<string, unknown>>,
  id: string,
): SourceRecord | null {
  if (!Object.hasOwn(sources, id) || sources[id]?.deleted === true) return null;
  try {
    return project(id, sources);
  } catch {
    return null;
  }
}

/**
 * Refuse a batch that would leave a derived source reading itself, another
 * derived source or nothing, or one input with more than
 * MAX_DERIVED_PER_SOURCE of them. A batch that touches no derivation passes
 * without reading other sources.
 */
function checkDerivations(
  sources: Record<string, Record<string, unknown>>,
  ops: readonly SourceOperation[],
): void {
  const defined = ops.filter(
    (op): op is SetSourceOperation => op.op === "set_source" && !!op.derive,
  );
  if (!defined.length) return;
  // Each source's input once the batch applies: null for one that is not
  // derived, absent for one the Page doesn't hold.
  const inputs = new Map<string, string | null>();
  for (const id of Object.keys(sources)) {
    const source = readable(sources, id);
    if (source) inputs.set(id, source.derive?.from ?? null);
  }
  for (const op of ops)
    if (op.op === "delete_source") inputs.delete(op.source_id);
    else inputs.set(op.source_id, op.derive?.from ?? null);
  for (const { source_id: id, derive } of defined) {
    const from = (derive as DeriveDefinition).from;
    if (from === id) fail("invalid_source", `${id} can't be derived from itself`);
    if (!inputs.has(from))
      fail("invalid_source", `${id} is derived from "${from}", which isn't a source on this Page`);
    if (inputs.get(from) !== null)
      fail(
        "invalid_source",
        `${id} is derived from "${from}", which is derived too. Derive it from "${inputs.get(from)}" instead.`,
      );
    const readers = [...inputs].filter(([, input]) => input === id).map(([reader]) => reader);
    if (readers.length)
      fail(
        "invalid_source",
        `${readers.join(", ")} ${readers.length === 1 ? "is" : "are"} derived from ${id}, so ${id} can't be derived itself`,
      );
    if ([...inputs.values()].filter((input) => input === from).length > MAX_DERIVED_PER_SOURCE)
      fail(
        "invalid_source",
        `Up to ${MAX_DERIVED_PER_SOURCE} sources can be derived from one source`,
      );
  }
}

/**
 * Every refusal setSources can give a batch, checked against `doc` without
 * writing: the batch's shape, the Page's source cap, and each operation's
 * source_revision against the source it names. `doc` may be a sources
 * document's genesis, for a Page that has none yet. Returns each operation's
 * current source, or null for one it creates.
 */
export function checkSources(
  doc: SourcesDoc | A.Doc<SourcesDoc> | null | undefined,
  operations: unknown,
): (SourceRecord | null)[] {
  return checkValidatedSources(doc, validatedSourceBatch(operations).operations);
}

export function checkValidatedSources(
  doc: SourcesDoc | A.Doc<SourcesDoc> | null | undefined,
  ops: readonly SourceOperation[],
) {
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
  checkDerivations(sources, ops);
  return ops.map((op) => {
    const id = op.source_id;
    if (sources[id]?.deleted === true)
      fail("source_not_found", "This source was deleted; create a source with a new ID", {
        source_id: id,
      });
    const previous = Object.hasOwn(sources, id) ? project(id, sources) : null;
    const expected = op.source_revision ?? null;
    if (!previous && expected !== null)
      fail(
        "source_not_found",
        "No source with this ID on this Page; pass source_revision null to create it",
        {
          source_id: id,
          source_revision: null,
        },
      );
    if (previous && expected !== previous.source_revision)
      fail(
        "stale_source",
        expected === null
          ? "This source exists; pass its source_revision to change it"
          : "This source changed since it was read; read it again",
        { source_id: id, source_revision: previous.source_revision },
      );
    if (previous && !validRevision(String(Number(previous.source_revision) + 1)))
      fail("invalid_source", "This source's revisions are exhausted");
    if (
      op.op === "set_source" &&
      op.source_from &&
      previous?.upstream?.modified &&
      !op.replace_modified
    )
      fail(
        "modified_source",
        "This source has local edits since it was copied from upstream; inspect the diff or pass replace_modified: true to replace it",
        {
          source_id: id,
          source_revision: previous.source_revision,
          current_asset_id: previous.asset_id,
          upstream: previous.upstream,
        },
      );
    return previous;
  });
}
