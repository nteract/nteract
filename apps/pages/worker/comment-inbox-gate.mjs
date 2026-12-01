/** The values that turn the comment inbox on, compared without case. */
const ON_VALUES = new Set(["true", "1", "on", "yes"]);

/**
 * The setting for the comment inbox push: `PAGES_COMMENT_INBOX`.
 *
 * The inbox is off by default. It is on only for `true`, `1`, `on` or `yes`,
 * in any letter case and trimmed. Unset, empty or any other value is off. A
 * non-string value (a wrangler `vars` boolean or number) reads as its string
 * form, so `true` and `1` are on and `false` and `0` are off. Unlike search
 * there is no epoch label.
 *
 * On, a Page host keeps a comment inbox push record
 * (worker/comment-inbox-writer.mjs) and pushes its threads to the Catalogs
 * of the people they concern, and each Catalog stores them in its inbox
 * tables (worker/user-comment-inbox.mjs). Off, a Page host creates no
 * writer and reads or writes no `host/comment-inbox-push` record, and a
 * Catalog creates no inbox table and answers the two inbox routes with 404.
 *
 * Nothing reads the inbox yet. While the inbox is off nothing reaches it: a
 * comment, a revocation or a purge in that time leaves a Catalog's rows as
 * they were, until the Page's host next pushes with the inbox on.
 *
 * The Page hosts and the Catalogs read the same value, so one deployment is
 * all on or all off. A host with the inbox on that pushes to a Catalog still
 * off (a deploy in progress) gets a 404 and retries later.
 */
export function commentInboxEnabled(env) {
  const raw = env?.PAGES_COMMENT_INBOX;
  if (raw === undefined || raw === null) return false;
  return ON_VALUES.has(String(raw).trim().toLowerCase());
}
