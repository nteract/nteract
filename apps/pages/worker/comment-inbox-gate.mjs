// @ts-check
/** The values that say the comment inbox is on, as unset does, compared
 * without case. Every other value turns it off. */
const ON_VALUES = new Set(["true", "1", "on", "yes"]);

/**
 * The setting for the comment inbox push: `PAGES_COMMENT_INBOX`.
 *
 * The inbox is on by default. Unset, or empty after trimming, is on, and so
 * are `true`, `1`, `on` and `yes`, in any letter case. Any other value is
 * off: `false`, `0`, `off`, `no`, and a mistyped attempt at one of them,
 * which never leaves the inbox on. A non-string value (a wrangler `vars`
 * boolean or number) reads as its string form.
 *
 * On, a Page host keeps a comment inbox push record
 * (worker/comment-inbox-writer.mjs) and pushes its threads to the Catalogs
 * of the people they concern, and each Catalog stores them in its inbox
 * tables (worker/user-comment-inbox.mjs). Off, a Page host creates no
 * writer and writes no `host/comment-inbox-push` record, and a Catalog
 * creates no inbox table and answers a push with 404.
 *
 * Deleting a Page is the exception. A permanent deletion sends its purged
 * removal to every inbox the Page reached whatever this setting says, and a
 * Catalog that has inbox tables applies it. Without that, a Page pushed
 * while the inbox was on and deleted after it was turned off would stay in
 * those inboxes for good, since a deleted Page never pushes again.
 *
 * While the inbox is off nothing else reaches it: a comment, a revocation
 * or a move to Trash in that time leaves a Catalog's rows as they were,
 * until the Page's host next loads with the inbox on and brings them up to
 * date from its record.
 *
 * The Page hosts and the Catalogs read the same value, so one deployment is
 * all on or all off. A host with the inbox on that pushes to a Catalog
 * still off (a deploy in progress) gets a 404 and retries later.
 *
 * @param {{ PAGES_COMMENT_INBOX?: unknown } | null | undefined} env
 * @returns {boolean}
 */
export function commentInboxEnabled(env) {
  const raw = env?.PAGES_COMMENT_INBOX;
  const value = raw === undefined || raw === null ? "" : String(raw).trim().toLowerCase();
  return !value || ON_VALUES.has(value);
}
