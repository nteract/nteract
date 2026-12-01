// @ts-check
/**
 * Who wrote a comment message, read from its `author`
 * (model/comments-doc.mjs).
 *
 * An author names the authenticated account (`principal`) and carries two
 * labels the writing client supplied: `driver`, the client it wrote through,
 * and `agent`, what a tool client said about itself. A person writes from
 * the Browser. Any other driver is an agent acting for the account it signed
 * in as, so an agent's message has its person's `principal`.
 *
 * The labels route and display. They never authorize: every reader of a
 * thread already holds the account's access to it.
 */

/**
 * @typedef {{
 *   principal?: unknown;
 *   driver?: unknown;
 *   agent?: { name?: unknown } | null;
 * } | null | undefined} CommentAuthorLike
 */

const BROWSER = "browser";

/**
 * @param {unknown} value
 * @returns {string}
 */
const trimmed = (value) => (typeof value === "string" ? value.trim() : "");

/** Whether an agent, not the account's person, wrote under `author`.
 * @param {CommentAuthorLike} author
 * @returns {author is { principal?: unknown; driver: string; agent?: { name?: unknown } | null }}
 */
export function isAgentAuthor(author) {
  const driver = trimmed(author?.driver);
  return Boolean(driver) && driver.toLowerCase() !== BROWSER;
}

/**
 * A key that is equal for two authors exactly when they are the same actor:
 * the same account, and either both its person or both the same agent. An
 * agent is the driver plus the name it gave, compared without case, so two
 * agents on one driver stay apart.
 * @param {CommentAuthorLike} author
 * @returns {string}
 */
export function actorKey(author) {
  const principal = typeof author?.principal === "string" ? author.principal : "";
  if (!isAgentAuthor(author)) return JSON.stringify([principal]);
  return JSON.stringify([
    principal,
    trimmed(author.driver).toLowerCase(),
    trimmed(author.agent?.name).toLowerCase(),
  ]);
}
