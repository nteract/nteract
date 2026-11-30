/**
 * The Page host's side of the per-user search index: who receives a Page's
 * search rows, and what one push carries. Pure; no I/O. The index side is
 * worker/user-search-index.mjs.
 *
 * A push names every section row of the Page in document order (`order`) and
 * carries the text of only the rows the host believes the recipient lacks
 * (`rows`). Each row's key is its section hash from
 * model/search-sections.mjs, so an unchanged section, even one that moved,
 * is never sent again. The host knows what it last pushed only while it
 * stays loaded; without that knowledge it sends the order alone, and the
 * recipient answers with the keys it is missing, which `rowsForMissing`
 * turns into a second push at the same content time.
 *
 * Every push carries the host's ACL and lifecycle revisions and its search
 * push state: a `revision` that rises each time the pushed content changes,
 * and the `snapshot` that names that content (pushSnapshot). The
 * recipient's index fences on all three revisions
 * (worker/user-search-index.mjs). When access changes or the Page leaves
 * the active state, `removedRecipients` names who must remove it.
 *
 * The host's search push record (`SEARCH_PUSH_KEY`) says what each
 * recipient's index holds; `planSync`, `aheadRecord` and `settledRecord`
 * plan one sync pass over it, which worker/search-push-writer.mjs runs.
 */
import { SEARCH_BUILDER_VERSION } from "../model/search-sections.mjs";
import { memberRow, pageState } from "./authz.mjs";

const READER_ROLES = new Set(["viewer", "commenter", "editor"]);

/**
 * The principals whose index holds this Page, `[{ principal, source }]`: the
 * owner as `owned`, then each person with a direct grant of a reading role
 * as `shared`. A direct grant is the Page's own member row as the host
 * reads it (memberRow); a row the host would not honour is not one.
 *
 * Access a person inherits from a Project is not a direct grant, and a
 * `none` row is a revocation even while Project access remains: a Project's
 * Pages reach its members through the Project owner's index, never as a
 * copy in their own.
 *
 * None while the Page is not active (trashed or deleted), the same check
 * the title projection makes before it delivers.
 */
export function searchRecipients(metadata) {
  if (pageState(metadata) !== "active") return [];
  const members = metadata.acl?.members;
  const recipients = [{ principal: metadata.owner, source: "owned" }];
  for (const principal of Object.keys(members ?? {}))
    if (principal !== metadata.owner && READER_ROLES.has(memberRow(members, principal)?.role))
      recipients.push({ principal, source: "shared" });
  return recipients;
}

/** One key per section, in order: the section's hash, and for the n-th
 * repeat of a hash (n from 1) `${hash}:${n}`. Hashes are hex, so a suffixed
 * key never equals another section's hash. */
export function pushKeys(sections) {
  const seen = new Map();
  return sections.map(({ hash }) => {
    const repeats = seen.get(hash) ?? 0;
    seen.set(hash, repeats + 1);
    return repeats ? `${hash}:${repeats}` : hash;
  });
}

const pushRow = (key, section) => ({
  key,
  anchor: section.anchor,
  node_id: section.node_id,
  heading: section.heading,
  heading_path: section.heading_path,
  text: section.text,
});

/** The host's ACL and lifecycle revisions for a push, read from Page
 * metadata as catalog-index.mjs reads them: an absent field is 0. */
export function pushRevisions(metadata) {
  return {
    aclRevision: metadata?.acl?.revision ?? 0,
    lifecycleRevision: metadata?.lifecycleRevision ?? 0,
  };
}

/**
 * The snapshot naming a Page's pushed content: SHA-256 hex of the section
 * builder's version, the title, whether the builder truncated, and the
 * section keys in order. It identifies a replay; it does not order two
 * contents (nextPushState does).
 */
export async function pushSnapshot({
  title,
  sections,
  truncated,
  builderVersion = SEARCH_BUILDER_VERSION,
}) {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(
      JSON.stringify([builderVersion, title, Boolean(truncated), pushKeys(sections)]),
    ),
  );
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/**
 * The Page host's search push state after naming `snapshot`: `{ revision,
 * snapshot }`. The same snapshot keeps `previous`; a different one takes the
 * next revision; with no previous state the revision starts at 1. The host
 * stores this state with the Page and reads it before each push, so the
 * revision never decreases and orders two contents for every recipient.
 */
export function nextPushState(previous, snapshot) {
  if (!previous) return { revision: 1, snapshot };
  if (previous.snapshot === snapshot) return previous;
  return { revision: previous.revision + 1, snapshot };
}

/** The push for `sections` carrying the rows whose key `include` accepts. */
function push(
  { pageId, title, sections, truncated, contentUpdatedAt, aclRevision, lifecycleRevision, state },
  include,
) {
  const order = pushKeys(sections);
  return {
    page_id: pageId,
    title,
    content_updated_at: contentUpdatedAt,
    acl_revision: aclRevision,
    lifecycle_revision: lifecycleRevision,
    revision: state.revision,
    snapshot: state.snapshot,
    builder_version: SEARCH_BUILDER_VERSION,
    truncated: Boolean(truncated),
    order,
    rows: order.flatMap((key, index) => (include(key) ? [pushRow(key, sections[index])] : [])),
  };
}

/**
 * The push for one Page: `{ pageId, title, sections, truncated,
 * contentUpdatedAt, aclRevision, lifecycleRevision, state, known }`, where
 * `title` is the title as listings store it (catalogTitle in
 * worker/catalog.mjs; the index refuses a longer one),
 * `sections` is model/search-sections.mjs's output, `contentUpdatedAt` the
 * host's content time or null when it has none, the revisions are the Page
 * host's `metadata.acl.revision` and `metadata.lifecycleRevision`, `state`
 * the host's nextPushState for this content, and `known` the Set of keys
 * this host last pushed, or null when it does not know. With `known`, the
 * push carries the rows outside it; with null, it carries none.
 */
export function planPush({ known, ...inputs }) {
  return push(inputs, known ? (key) => !known.has(key) : () => false);
}

/** The follow-up to a push the recipient answered with `missing`: the same
 * order, revisions, push state and content time, carrying exactly those
 * rows. */
export function rowsForMissing(inputs, missing) {
  const wanted = new Set(missing);
  return push(inputs, (key) => wanted.has(key));
}

/**
 * The Page host's search push record, normative in the Page host's storage:
 * `{ revision, snapshot, heads, held }`.
 *
 * - `revision`, `snapshot`: nextPushState's state for the content last
 *   built. Recipients fence on `revision`, so it never decreases.
 * - `heads`: the Page document's Automerge heads when `snapshot` was built.
 * - `held[principal]`: the push revision that principal's index acknowledged
 *   complete. `0` means a push may have landed without an acknowledgement.
 *   A principal absent from `held` holds nothing from this host.
 *
 * Nothing can regenerate it: a lower revision would be refused by every
 * index, and a lost `held` entry would leave a revoked reader's copy in
 * place. Only the Page's deletion removes it.
 */
export const SEARCH_PUSH_KEY = "host/search-push";

const isRevision = (value) => Number.isSafeInteger(value) && value >= 0;

/** The stored record, or null when there is none. Throws for a malformed
 * one: reading it as absent would restart its revision. */
export function searchPushRecord(value) {
  if (value === undefined || value === null) return null;
  const valid =
    typeof value === "object" &&
    Number.isSafeInteger(value.revision) &&
    value.revision >= 1 &&
    typeof value.snapshot === "string" &&
    (value.heads === null || Array.isArray(value.heads)) &&
    value.held !== null &&
    typeof value.held === "object" &&
    Object.values(value.held).every(isRevision);
  if (!valid) throw Error("The search push record is malformed");
  return value;
}

/** Whether two head lists name the same document state, in any order. */
function sameHeads(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
  const sorted = [...b].sort();
  return [...a].sort().every((head, index) => head === sorted[index]);
}

/**
 * One sync pass's deliveries: `{ pushes: [{ principal, source }], removals:
 * [principal] }`. `recipients` is searchRecipients for the Page now,
 * `revision` the push revision of the content this pass built, and `built`
 * whether it built any. Pushes go to recipients whose `held` value is not
 * `revision`, and only when something was built. Removals go to every
 * principal in `held` that is not a recipient.
 */
export function planSync(record, { recipients, revision, built }) {
  const held = record?.held ?? {};
  const listed = new Set(recipients.map((recipient) => recipient.principal));
  return {
    pushes: built ? recipients.filter(({ principal }) => held[principal] !== revision) : [],
    removals: Object.keys(held).filter((principal) => !listed.has(principal)),
  };
}

/**
 * Whether a host restoring `record` has a pass to run: there is no record,
 * the document's `heads` differ from the record's (null `heads`: no open
 * document, so no comparison), a recipient's `held` value is not the
 * record's revision, or a principal in `held` is no longer a recipient.
 */
export function syncPending(record, { heads, recipients }) {
  if (!record) return true;
  if (heads !== null && !sameHeads(heads, record.heads)) return true;
  const listed = new Set(recipients.map((recipient) => recipient.principal));
  return (
    recipients.some(({ principal }) => record.held[principal] !== record.revision) ||
    Object.keys(record.held).some((principal) => !listed.has(principal))
  );
}

/**
 * The record a pass stores before its first delivery. With `state` (the
 * pass built content) it takes that push state and `heads`, and holds `0`
 * for each push target not yet in `held`, so a push that lands without an
 * acknowledgement still gets its removal. Without `state` the record is
 * unchanged. Returns `record` itself when nothing changes.
 */
export function aheadRecord(record, { state, heads, pushes }) {
  if (!state) return record;
  const held = { ...record?.held };
  for (const { principal } of pushes) held[principal] ??= 0;
  const next = { revision: state.revision, snapshot: state.snapshot, heads, held };
  return record &&
    record.revision === next.revision &&
    record.snapshot === next.snapshot &&
    sameHeads(record.heads, heads) &&
    Object.keys(held).length === Object.keys(record.held).length
    ? record
    : next;
}

/**
 * The record after a pass's acknowledgements: `held[p]` is the record's
 * revision for each principal in `pushed`, and each principal in `removed`
 * leaves `held`. Returns `record` itself when nothing changes.
 */
export function settledRecord(record, { pushed, removed }) {
  if (!pushed.length && !removed.length) return record;
  const held = { ...record.held };
  for (const principal of pushed) held[principal] = record.revision;
  for (const principal of removed) delete held[principal];
  return { ...record, held };
}

/** The principals whose index must remove the Page when its metadata moves
 * from `previous` to `next`: recipients of `previous` that `next` no longer
 * lists. Trashing a Page names every recipient. */
export function removedRecipients(previous, next) {
  const kept = new Set(searchRecipients(next).map((recipient) => recipient.principal));
  return searchRecipients(previous)
    .map((recipient) => recipient.principal)
    .filter((principal) => !kept.has(principal));
}
