// @ts-check
import { cbor } from "../shared/cbor.mjs";
import { authorOf, boundedWriter } from "../model/author.mjs";

/**
 * @typedef {import("../types/pages.d.ts").PagesDurableObjectStorage} PagesDurableObjectStorage
 * @typedef {import("../types/pages.d.ts").PagesAgentAssertion} PagesAgentAssertion
 * @typedef {import("../model/author.mjs").AuthorIdentity} AuthorIdentity
 * @typedef {import("../model/author.mjs").StoredAuthor} StoredAuthor
 * @typedef {StoredAuthor & { via: "tool" | "sync" }} ResolvedWriter
 * @typedef {{ actor: string; author?: string | null }} DecodedChangeWriter
 * @typedef {{ principal?: string; displayName?: string; driver?: string } | null | undefined} ActorClaim
 */

// Who wrote a host edit. A journaled host mutation a caller asked for
// (worker/mutations.mjs) authors its change under a fresh host actor, the
// Page host's persisted prefix and 8 random bytes, and sets the change's own
// Automerge `author` to its writer id. The id names one record under
// `plain/writer/<id>`: the authorOf shape (model/author.mjs) of the
// authenticated account and the agent labels its client sent, bounded by
// WRITER_LIMITS. The id is the first 8 bytes of the SHA-256 of that record,
// so a writer is stored once however many edits it makes, and a retry
// derives the same id.
//
// Trust rule: an `author` is believed only on a change whose actor is under
// the host prefix. SyncHost refuses that prefix from every browser, so only
// the host authors under it. Any peer can set `author` on its own changes;
// on any other actor the field is ignored and the writer is the actor's
// claim. A host change with no author (the host's own edits, every host edit
// stored before writers were recorded) or an author with no record names no
// writer.

export const WRITER_PREFIX = "plain/writer/";
const ID = /^[0-9a-f]{16}$/;
/** @param {Uint8Array} bytes */
const hex = (bytes) => Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");

/** Key-sorted JSON, so equal records hash alike whatever their key order.
 * @param {unknown} value
 * @returns {string}
 */
const canonical = (value) =>
  JSON.stringify(value, (_key, item) =>
    item && typeof item === "object" && !Array.isArray(item)
      ? Object.fromEntries(
          Object.keys(item)
            .sort()
            .map((key) => [key, /** @type {Record<string, unknown>} */ (item)[key]]),
        )
      : item,
  );

/** The writer record of a host edit by `identity`, with its client's
 * `agent` labels: the authorOf shape comments and sources store, its display
 * name cut to WRITER_LIMITS (boundedWriter) before it is hashed or stored.
 * @param {AuthorIdentity} identity
 * @param {PagesAgentAssertion | null | undefined} [agent]
 * @returns {StoredAuthor}
 */
export const hostWriter = (identity, agent) => boundedWriter(authorOf(identity, agent));

/** A writer record's 16-hex id, the `author` its edits carry.
 * @param {StoredAuthor} writer
 * @returns {Promise<string>}
 */
export async function writerId(writer) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(canonical(writer)));
  return hex(new Uint8Array(digest).slice(0, 8));
}

/**
 * The id of `writer` and the storage writes that record it: none when the
 * record is already stored. The caller puts them in the same storage put as
 * the journal entry that holds the edit's change bytes, so no stored history
 * names a writer that has no record. A stored record that differs from
 * `writer` under the same id refuses the write rather than rename anyone.
 * @param {PagesDurableObjectStorage} storage
 * @param {StoredAuthor} writer
 * @returns {Promise<{ id: string; writes: Record<string, Uint8Array> }>}
 */
export async function recordWriter(storage, writer) {
  const id = await writerId(writer);
  const key = WRITER_PREFIX + id;
  const stored = /** @type {ArrayBuffer | Uint8Array | undefined} */ (await storage.get(key));
  if (stored === undefined) return { id, writes: { [key]: new Uint8Array(cbor.encode(writer)) } };
  if (canonical(cbor.decode(new Uint8Array(stored))) !== canonical(writer))
    throw Object.assign(new Error("A different writer is recorded under this id"), {
      status: 500,
      code: "writer_conflict",
    });
  return { id, writes: {} };
}

/**
 * Who wrote `changes` (`{ actor, author }`, as decoded), as a function from
 * one such change to a writer or null. A change under the host prefix
 * resolves through the record its `author` names (`via: "tool"`); any other
 * through its actor's claim, `claim(actor)` (`via: "sync"`), whatever author
 * it carries. A claim the host made for itself, an unclaimed actor, a host
 * change without an author and an author without a record resolve to null:
 * the read says the writer is unrecorded and never guesses. Each distinct
 * writer record is read once.
 * @param {{
 *   storage: PagesDurableObjectStorage;
 *   prefix?: string | null;
 *   claim?: (actor: string) => ActorClaim;
 * }} context
 * @param {readonly DecodedChangeWriter[]} changes
 * @returns {Promise<(change: DecodedChangeWriter) => ResolvedWriter | null>}
 */
export async function resolveWriters({ storage, prefix, claim }, changes) {
  /** @param {DecodedChangeWriter} change */
  const hosted = (change) => !!prefix && change.actor.startsWith(prefix);
  /** @type {Map<string, ResolvedWriter | null>} */
  const records = new Map();
  for (const change of changes) {
    const id = hosted(change) && ID.test(change.author ?? "") ? change.author : null;
    if (!id || records.has(id)) continue;
    const bytes = /** @type {ArrayBuffer | Uint8Array | undefined} */ (
      await storage.get(WRITER_PREFIX + id)
    );
    records.set(
      id,
      bytes === undefined
        ? null
        : {
            .../** @type {StoredAuthor} */ (cbor.decode(new Uint8Array(bytes))),
            via: "tool",
          },
    );
  }
  /** @type {Map<string, ResolvedWriter | null>} */
  const claims = new Map();
  return (change) => {
    if (hosted(change))
      return (change.author && ID.test(change.author) && records.get(change.author)) || null;
    if (!claims.has(change.actor)) {
      const claimed = claim?.(change.actor);
      claims.set(
        change.actor,
        typeof claimed?.principal === "string"
          ? {
              principal: claimed.principal,
              displayName: claimed.displayName ?? "Collaborator",
              driver: claimed.driver ?? "Browser",
              via: "sync",
            }
          : null,
      );
    }
    return claims.get(change.actor) ?? null;
  };
}
