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
 */
import { SEARCH_BUILDER_VERSION } from "../model/search-sections.mjs";

const READER_ROLES = new Set(["viewer", "commenter", "editor"]);

/**
 * The principals whose index holds this Page, `[{ principal, source }]`: the
 * owner as `owned`, then each direct member with a reading role as `shared`.
 * It is the same list the Page host's title projection delivers to. Project
 * members are not in it; a Project's Pages reach them through the Project
 * owner's index.
 */
export function searchRecipients(metadata) {
  const recipients = [{ principal: metadata.owner, source: "owned" }];
  for (const [principal, member] of Object.entries(metadata.acl?.members ?? {}))
    if (principal !== metadata.owner && READER_ROLES.has(member?.role))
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

/** The push for `sections` carrying the rows whose key `include` accepts. */
function push({ pageId, title, sections, truncated, contentUpdatedAt }, include) {
  const order = pushKeys(sections);
  return {
    page_id: pageId,
    title,
    content_updated_at: contentUpdatedAt,
    builder_version: SEARCH_BUILDER_VERSION,
    truncated: Boolean(truncated),
    order,
    rows: order.flatMap((key, index) => (include(key) ? [pushRow(key, sections[index])] : [])),
  };
}

/**
 * The push for one Page: `{ pageId, title, sections, truncated,
 * contentUpdatedAt, known }`, where `sections` is model/search-sections.mjs's
 * output and `known` the Set of keys this host last pushed, or null when it
 * does not know. With `known`, the push carries the rows outside it; with
 * null, it carries none.
 */
export function planPush({ known, ...inputs }) {
  return push(inputs, known ? (key) => !known.has(key) : () => false);
}

/** The follow-up to a push the recipient answered with `missing`: the same
 * order and content time, carrying exactly those rows. */
export function rowsForMissing(inputs, missing) {
  const wanted = new Set(missing);
  return push(inputs, (key) => wanted.has(key));
}
