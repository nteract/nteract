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

/** The principals whose index must remove the Page when its metadata moves
 * from `previous` to `next`: recipients of `previous` that `next` no longer
 * lists. Trashing a Page names every recipient. */
export function removedRecipients(previous, next) {
  const kept = new Set(searchRecipients(next).map((recipient) => recipient.principal));
  return searchRecipients(previous)
    .map((recipient) => recipient.principal)
    .filter((principal) => !kept.has(principal));
}
