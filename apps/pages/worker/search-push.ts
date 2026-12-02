/**
 * The Page host's side of the per-user search index: who receives a Page's
 * search rows, and what one push carries. Pure; no I/O. The index side is
 * worker/user-search-index.ts.
 *
 * A push names every section row of the Page in document order (`order`) and
 * carries the text of only the rows the host believes the recipient lacks
 * (`rows`). Each row's key is its section hash from
 * model/search-sections.ts, so an unchanged section, even one that moved,
 * is never sent again. The host knows what it last pushed only while it
 * stays loaded; without that knowledge it sends the order alone, and the
 * recipient answers with the keys it is missing, which `rowsForMissing`
 * turns into a second push at the same content time.
 *
 * Every push carries the host's ACL and lifecycle revisions and its search
 * push state: a `revision` that rises each time the pushed content or its
 * content time changes, and the `snapshot` that names that content
 * (pushSnapshot). The
 * recipient's index fences on all three revisions
 * (worker/user-search-index.ts). When access changes or the Page leaves
 * the active state, `removedRecipients` names who must remove it.
 *
 * The host's search push record (`SEARCH_PUSH_KEY`) says what each
 * recipient's index holds; `planSync`, `aheadRecord` and `settledRecord`
 * plan one sync pass over it, which worker/search-push-writer.ts runs.
 */
import { SEARCH_BUILDER_VERSION } from "../model/search-sections.ts";
import { memberRow, pageState } from "./authz.ts";

export type SearchRecipientSource = "owned" | "shared";
export type SearchRecipient = { principal: string; source: SearchRecipientSource };
export type SearchSection = {
  hash: string;
  anchor: string | null;
  node_id: string | null;
  heading: string | null;
  heading_path: string[];
  text: string;
};
export type SearchPushRow = {
  key: string;
  anchor: string | null;
  node_id: string | null;
  heading: string | null;
  heading_path: string[];
  text: string;
};
export type PushState = {
  revision: number;
  snapshot: string;
  contentUpdatedAt: string | null;
};
export type PushRecord = {
  revision: number;
  snapshot: string;
  contentUpdatedAt: string | null;
  heads: string[] | null;
  held: Record<string, number>;
  [key: string]: unknown;
};
export type SearchPushInputs = {
  pageId: string;
  title: string;
  sections: readonly SearchSection[];
  truncated?: boolean;
  contentUpdatedAt: string | null;
  aclRevision: number;
  lifecycleRevision: number;
  state: PushState;
};
export type SearchPushPayload = {
  page_id: string;
  title: string;
  content_updated_at: string | null;
  acl_revision: number;
  lifecycle_revision: number;
  revision: number;
  snapshot: string;
  builder_version: number;
  truncated: boolean;
  order: string[];
  rows: SearchPushRow[];
};
export type PageMetadataLike = {
  owner?: string;
  pageId?: string;
  lifecycleRevision?: number;
  acl?: { revision?: number; members?: Record<string, unknown> } | null;
  [key: string]: unknown;
};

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
export function searchRecipients(metadata: PageMetadataLike | null | undefined): SearchRecipient[] {
  if (!metadata || pageState(metadata) !== "active") return [];
  const members = metadata.acl?.members;

  const recipients: SearchRecipient[] = [{ principal: metadata.owner as string, source: "owned" }];
  for (const principal of Object.keys(members ?? {})) {
    const role = memberRow(members, principal)?.role;
    if (principal !== metadata.owner && typeof role === "string" && READER_ROLES.has(role))
      recipients.push({ principal, source: "shared" });
  }
  return recipients;
}

/**
 * One key per section, in order: the section's hash, and for the n-th
 * repeat of a hash (n from 1) `${hash}:${n}`. Hashes are hex, so a suffixed
 * key never equals another section's hash.
 */
export function pushKeys(sections: readonly { hash: string }[]): string[] {
  const seen: Map<string, number> = new Map();
  return sections.map(({ hash }) => {
    const repeats = seen.get(hash) ?? 0;
    seen.set(hash, repeats + 1);
    return repeats ? `${hash}:${repeats}` : hash;
  });
}

const pushRow = (key: string, section: SearchSection): SearchPushRow => ({
  key,
  anchor: section.anchor,
  node_id: section.node_id,
  heading: section.heading,
  heading_path: section.heading_path,
  text: section.text,
});

/**
 * The host's ACL and lifecycle revisions for a push, read from Page
 * metadata as catalog-index.ts reads them: an absent field is 0.
 */
export function pushRevisions(metadata: PageMetadataLike | null | undefined): {
  aclRevision: number;
  lifecycleRevision: number;
} {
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
}: {
  title: string;
  sections: readonly { hash: string }[];
  truncated?: boolean;
  builderVersion?: number;
}): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(
      JSON.stringify([builderVersion, title, Boolean(truncated), pushKeys(sections)]),
    ),
  );
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/**
 * The Page host's search push state after naming `snapshot` at content time
 * `contentUpdatedAt` (ISO, or null): `{ revision, snapshot, contentUpdatedAt
 * }`. The same snapshot and content time keep `previous`'s revision; a
 * change to either takes the next revision; with no previous state the
 * revision starts at 1. A content time that moves without a new snapshot (a
 * formatting-only edit, a changed link target) still takes a revision, so
 * every recipient is behind and its index takes the later time. The host
 * stores this state with the Page and reads it before each push, so the
 * revision never decreases and orders two contents for every recipient.
 */
export function nextPushState(
  previous:
    | { revision: number; snapshot: string; contentUpdatedAt?: string | null }
    | null
    | undefined,
  snapshot: string,
  contentUpdatedAt: string | null = null,
): PushState {
  if (!previous) return { revision: 1, snapshot, contentUpdatedAt };
  if (previous.snapshot === snapshot && (previous.contentUpdatedAt ?? null) === contentUpdatedAt)
    return { revision: previous.revision, snapshot, contentUpdatedAt };
  return { revision: previous.revision + 1, snapshot, contentUpdatedAt };
}

/**
 * The push for `sections` carrying the rows whose key `include` accepts.
 */
function push(
  {
    pageId,
    title,
    sections,
    truncated,
    contentUpdatedAt,
    aclRevision,
    lifecycleRevision,
    state,
  }: SearchPushInputs,
  include: (key: string) => boolean,
): SearchPushPayload {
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
 * worker/catalog.ts; the index refuses a longer one),
 * `sections` is model/search-sections.ts's output, `contentUpdatedAt` the
 * host's content time or null when it has none, the revisions are the Page
 * host's `metadata.acl.revision` and `metadata.lifecycleRevision`, `state`
 * the host's nextPushState for this content, and `known` the Set of keys
 * this host last pushed, or null when it does not know. With `known`, the
 * push carries the rows outside it; with null, it carries none.
 */
export function planPush({
  known,
  ...inputs
}: SearchPushInputs & { known?: ReadonlySet<string> | null }): SearchPushPayload {
  return push(inputs, known ? (key) => !known.has(key) : () => false);
}

/**
 * The follow-up to a push the recipient answered with `missing`: the same
 * order, revisions, push state and content time, carrying exactly those
 * rows.
 */
export function rowsForMissing(
  inputs: SearchPushInputs,
  missing: Iterable<string>,
): SearchPushPayload {
  const wanted = new Set(missing);
  return push(inputs, (key) => wanted.has(key));
}

/**
 * The Page host's search push record, normative in the Page host's storage:
 * `{ revision, snapshot, contentUpdatedAt, heads, held }`.
 *
 * - `revision`, `snapshot`, `contentUpdatedAt`: nextPushState's state for
 *   the content last built. Recipients fence on `revision`, so it never
 *   decreases. A record stored without `contentUpdatedAt` reads as null
 *   (searchPushRecord), so its first pass with a content time takes the
 *   next revision.
 * - `heads`: the Page document's Automerge heads when `snapshot` was built.
 * - `held[principal]`: the push revision that principal's index acknowledged
 *   complete, or the removal it acknowledged has not happened yet. `0`
 *   means a push or a removal may have landed without an acknowledgement,
 *   so the principal gets a push while it is a recipient and a removal
 *   while it is not. A principal absent from `held` holds nothing from this
 *   host.
 *
 * Nothing can regenerate it: a lower revision would be refused by every
 * index, and a lost `held` entry would leave a revoked reader's copy in
 * place. Only the Page's deletion removes it, once every principal in
 * `held` has answered its removal (removeDeletedPage in
 * search-push-writer.ts).
 */
export const SEARCH_PUSH_KEY = "host/search-push";

const isRevision = (value: unknown) =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

/**
 * The stored search push record (`SEARCH_PUSH_KEY`), as pushRecord reads
 * it.
 */
export function searchPushRecord(value: unknown): PushRecord | null {
  return pushRecord(value, "search push");
}

/**
 * A stored push record of this shape, or null when there is none: the
 * search push record, and the comment inbox's (comment-inbox-push.ts),
 * which `label` names in the error. A record without `contentUpdatedAt`
 * reads with it null. Throws for a malformed one: reading it as absent would
 * restart its revision.
 */
export function pushRecord(value: unknown, label: string): PushRecord | null {
  if (value === undefined || value === null) return null;
  const candidate = value as Record<string, unknown>;
  const valid =
    typeof value === "object" &&
    typeof candidate.revision === "number" &&
    Number.isSafeInteger(candidate.revision) &&
    candidate.revision >= 1 &&
    typeof candidate.snapshot === "string" &&
    (candidate.contentUpdatedAt === undefined ||
      candidate.contentUpdatedAt === null ||
      typeof candidate.contentUpdatedAt === "string") &&
    (candidate.heads === null || Array.isArray(candidate.heads)) &&
    candidate.held !== null &&
    typeof candidate.held === "object" &&
    Object.values(candidate.held).every(isRevision);
  if (!valid) throw Error(`The ${label} record is malformed`);
  const record = value as PushRecord;
  return record.contentUpdatedAt === undefined ? { ...record, contentUpdatedAt: null } : record;
}

/**
 * Whether two head lists name the same document state, in any order.
 */
function sameHeads(
  a: readonly string[] | null | undefined,
  b: readonly string[] | null | undefined,
): boolean {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
  const sorted = [...b].sort();
  return [...a].sort().every((head, index) => head === sorted[index]);
}

/**
 * One sync pass's deliveries: `{ pushes: [{ principal, source }], removals:
 * [principal] }`. `recipients` is searchRecipients for the Page now,
 * `revision` the push revision of the content this pass built, and `built`
 * whether it built any. Pushes go to recipients whose `held` value is not
 * `revision`, and to every recipient in `refresh` (a Set of principals
 * whose Catalog asked for the Page, whatever `held` says), and only when
 * something was built. Removals go to every principal in `held` that is not
 * a recipient.
 */
export function planSync(
  record: PushRecord | null,
  {
    recipients,
    revision,
    built,
    refresh = new Set(),
  }: {
    recipients: readonly SearchRecipient[];
    revision: number | null;
    built: boolean;
    refresh?: ReadonlySet<string>;
  },
): { pushes: SearchRecipient[]; removals: string[] } {
  const held = record?.held ?? {};
  const listed = new Set(recipients.map((recipient) => recipient.principal));
  return {
    pushes: built
      ? recipients.filter(({ principal }) => refresh.has(principal) || held[principal] !== revision)
      : [],
    removals: Object.keys(held).filter((principal) => !listed.has(principal)),
  };
}

/**
 * Whether a host restoring `record` has a pass to run: there is no record,
 * the document's `heads` or the host's content time `contentUpdatedAt`
 * differ from the record's (null `heads`: no open document, so neither is
 * compared; an undefined `contentUpdatedAt` is not compared), a
 * recipient's `held` value is not the record's revision, or a principal in
 * `held` is no longer a recipient.
 */
export function syncPending(
  record: PushRecord | null,
  {
    heads,
    recipients,
    contentUpdatedAt,
  }: {
    heads: readonly string[] | null;
    recipients: readonly SearchRecipient[];
    contentUpdatedAt?: string | null;
  },
): boolean {
  if (!record) return true;
  if (heads !== null) {
    if (!sameHeads(heads, record.heads)) return true;
    if (contentUpdatedAt !== undefined && contentUpdatedAt !== (record.contentUpdatedAt ?? null))
      return true;
  }
  const listed = new Set(recipients.map((recipient) => recipient.principal));
  return (
    recipients.some(({ principal }) => record.held[principal] !== record.revision) ||
    Object.keys(record.held).some((principal) => !listed.has(principal))
  );
}

/**
 * Whether two `held` maps name the same principals at the same values.
 */
function sameHeld(a: Record<string, number>, b: Record<string, number>): boolean {
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((key) => a[key] === b[key]);
}

/**
 * The record a pass stores before its first delivery. It holds `0` for each
 * push target not yet in `held`, so a push that lands without an
 * acknowledgement still gets its removal, and `0` for each removal target
 * (`removals`), so a removal that lands without an acknowledgement still
 * gets a push if the principal becomes a recipient again. With `state` (the
 * pass built content) it takes that push state and `heads`; without it,
 * the record keeps its own. Returns `record` itself when nothing changes.
 */
export function aheadRecord(
  record: PushRecord | null,
  {
    state,
    heads,
    pushes,
    removals = [],
  }: {
    state: PushState | null;
    heads: string[] | null;
    pushes: readonly SearchRecipient[];
    removals?: readonly string[];
  },
): PushRecord | null {
  if (!state && !record) return record;

  const held: Record<string, number> = { ...record?.held };
  if (state) for (const { principal } of pushes) held[principal] ??= 0;
  for (const principal of removals) held[principal] = 0;

  const next: PushRecord = state
    ? {
        revision: state.revision,
        snapshot: state.snapshot,
        contentUpdatedAt: state.contentUpdatedAt ?? null,
        heads,
        held,
      }
    : { ...(record as PushRecord), held };
  return record &&
    record.revision === next.revision &&
    record.snapshot === next.snapshot &&
    (record.contentUpdatedAt ?? null) === next.contentUpdatedAt &&
    (record.heads === next.heads || sameHeads(record.heads, next.heads)) &&
    sameHeld(record.held, held)
    ? record
    : next;
}

/**
 * The record after a pass's acknowledgements: `held[p]` is the record's
 * revision for each principal in `pushed`, and each principal in `removed`
 * leaves `held`. Returns `record` itself when nothing changes.
 */
export function settledRecord<T extends PushRecord>(
  record: T,
  { pushed, removed }: { pushed: readonly string[]; removed: readonly string[] },
): T {
  if (!pushed.length && !removed.length) return record;
  const held = { ...record.held };
  for (const principal of pushed) held[principal] = record.revision;
  for (const principal of removed) delete held[principal];
  return { ...record, held };
}

/**
 * The principals whose index must remove the Page when its metadata moves
 * from `previous` to `next`: recipients of `previous` that `next` no longer
 * lists. Trashing a Page names every recipient.
 */
export function removedRecipients(
  previous: PageMetadataLike | null | undefined,
  next: PageMetadataLike | null | undefined,
): string[] {
  const kept = new Set(searchRecipients(next).map((recipient) => recipient.principal));
  return searchRecipients(previous)
    .map((recipient) => recipient.principal)
    .filter((principal) => !kept.has(principal));
}
