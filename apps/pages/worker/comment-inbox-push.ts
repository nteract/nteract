/**
 * The Page host's side of the comment inbox: which threads a Page's comments
 * document holds, who each one concerns, and what one push carries. Pure; no
 * I/O. The Catalog side is worker/user-comment-inbox.ts, and
 * docs/memos/pages-comment-notifications.md has the design.
 *
 * A row is one thread, read from the comments document
 * (model/comments-doc.ts): its status, the passage it quotes, its first
 * message, who wrote in it and its newest message. A push is every row one
 * recipient should hold for one Page, each marked with whether the
 * recipient takes part in it, newest activity first, and the
 * recipient's Catalog replaces the Page's rows with it. A thread that is
 * deleted, or that a recipient no longer takes part in, is absent from the
 * next push; nothing sends a removal for one thread.
 *
 * Every push carries the host's ACL and lifecycle revisions and its comment
 * push `revision`, which rises each time the rows or the title change
 * (inboxSnapshot names them). The recipient's inbox fences on all three.
 *
 * The host's record of what each Catalog acknowledged
 * (`COMMENT_INBOX_PUSH_KEY`) has the search push record's shape, and
 * search-push.ts's nextPushState, planSync, aheadRecord, settledRecord and
 * syncPending plan a pass over it. `heads` there are the comments
 * document's, and `contentUpdatedAt` is always null. The revision is one
 * number for the Page, so a change to any thread sends each recipient its
 * rows again, changed or not.
 */
import * as A from "@automerge/automerge/slim";
import { commentTables, tableCommentPreview } from "../model/comment-table.ts";
import { selectionContext, type PageDoc } from "../model/comments.ts";
import { WRITER_LIMITS } from "../model/author.ts";
import { normalizeIconName } from "../model/icon-catalog.ts";
import { actorKey } from "../model/comment-actor.ts";
import { byCreated, createdOrder } from "../model/comment-order.ts";
import { commentBodyProjection, commentPreviewText } from "../model/comment-read.ts";
import { commentThreads } from "../model/comments-doc.ts";
import { collectSpanMentions } from "../model/mention-refs.ts";
import { markerType } from "../model/node-registry.ts";
import { extractMentionsFromText } from "../shared/mentions.ts";
import { normalizeAgentSlug } from "../shared/agent-avatars.ts";
import { memberRow, pageState } from "./authz.ts";

/**
 * The comment push record, normative in the Page host's storage: `{
 * revision, snapshot, contentUpdatedAt: null, heads, held }`, as
 * search-push.ts describes for `SEARCH_PUSH_KEY`. Nothing can regenerate
 * it: a lower revision would be refused by every inbox, and a lost `held`
 * entry would leave a removed reader's rows in place.
 *
 * The comment inbox writer adds `reached`, every principal a push was ever
 * sent to. It only grows until the Page is permanently deleted: a pass
 * reaches at most BOUNDS.recipients, and nothing bounds the accounts that
 * write on one Page over its life. The record is one storage value, so its
 * ceiling is that value's size, some thousands of principals. A Page that
 * could pass it needs `reached` in keys of its own.
 */
export const COMMENT_INBOX_PUSH_KEY = "host/comment-inbox-push";

/** Bumped when inboxThreads changes what a row holds, so every host takes a
 * new push revision and every inbox takes the new rows. */
export const COMMENT_INBOX_BUILDER_VERSION = 4;

/**
 * - `threads`: the most rows one push carries.
 * - `bytes`: the most UTF-8 bytes of rows one push carries, well inside the
 *   1 MiB a Catalog reads from a host call (worker/auth.ts readJson).
 * - `text`: the most UTF-16 code units of a quote, an opening or a preview,
 *   the unit the Catalog measures them in.
 * - `actors`: the most writers a row names.
 * - `mentions`: the most normalized `@handle` mentions kept from the newest message.
 * - `recipients`: the most Catalogs one Page pushes to, the owner included.
 */
export const COMMENT_INBOX_BOUNDS = Object.freeze({
  threads: 200,
  bytes: 512 * 1024,
  text: 160,
  actors: 8,
  mentions: 8,
  recipients: 64,
});

export const COMMENT_INBOX_SOURCES: readonly InboxSource[] = Object.freeze(["owned", "shared"]);

/**
 * What crosses from a Page host to a Catalog, and the host's own row.
 */
export type InboxSource = "owned" | "shared";
export type InboxRecipient = { principal: string; source: InboxSource };
export type InboxAgent = { name?: string; model?: string; icon?: string };
export type InboxAuthor = {
  principal: string;
  displayName: string;
  driver: string;
  agent?: InboxAgent;
};
export type InboxLast = {
  message_id: string;
  created_at: string;
  author: InboxAuthor;
  preview: string;
  mentions?: string[];
};
export type InboxRow = {
  thread_id: string;
  status: "open" | "resolved";
  quote: string;
  opening: string;
  message_count: number;
  actors: InboxAuthor[];
  last: InboxLast;
};
/** A row as the host builds it (inboxThreads). */
export type InboxThread = InboxRow & {
  participants: string[];
  mentionedUsers?: string[];
  newest: { counter: number; actor: string };
};
/** A row as one recipient is sent it. */
export type InboxWireThread = InboxRow & { participating: boolean };
/** The body's `push` of `/internal/comment-inbox-push`. */
export type InboxPush = {
  page_id: string;
  title: string;
  acl_revision: number;
  lifecycle_revision: number;
  revision: number;
  truncated: boolean;
  threads: InboxWireThread[];
};
/** The body of `/internal/comment-inbox-remove`. */
export type InboxRemoval = {
  page_id: string;
  acl_revision: number;
  lifecycle_revision: number;
  revision: number;
  purged?: true;
};

const READER_ROLES = new Set(["viewer", "commenter", "editor"]);

/**
 * `value` on one line, cut to `max` UTF-16 code units, the unit `length`
 * counts and the Catalog checks. The cut never leaves half a surrogate
 * pair.
 */
function line(value: unknown, max: number) {
  const text = value === null || value === undefined ? "" : String(value);
  const cut = text.replace(/\s+/gu, " ").trim().slice(0, max);
  return /[\ud800-\udbff]$/.test(cut) ? cut.slice(0, -1) : cut;
}

/**
 * A message's author within WRITER_LIMITS, holding only the fields an
 * author has (model/author.ts). Its labels are what the writer supplied.
 */
function rowAuthor(author: import("../model/comments-doc.ts").CommentAuthor): InboxAuthor {
  const name = line(author?.agent?.name, WRITER_LIMITS.agentName);
  const model = line(author?.agent?.model, WRITER_LIMITS.agentModel);
  const rawIcon = author?.agent?.icon;
  const icon =
    typeof rawIcon === "string" && normalizeIconName(rawIcon) === rawIcon ? rawIcon : undefined;
  return {
    principal: typeof author?.principal === "string" ? author.principal : "",
    displayName: line(author?.displayName, WRITER_LIMITS.displayName),
    driver: line(author?.driver, WRITER_LIMITS.driver),
    ...((name || model || icon) && {
      agent: { ...(name && { name }), ...(model && { model }), ...(icon && { icon }) },
    }),
  };
}

const preview = (message: Parameters<typeof commentPreviewText>[0]) =>
  line(commentPreviewText(message), COMMENT_INBOX_BOUNDS.text);

/**
 * Normalized `@handle` mentions from a comment message's prose and own-agent
 * `<Agent slug="..." owner="..." />` embeds, skipping code blocks, inline code
 * spans, and hyperlinks.
 */
export function extractCommentMentions(
  message: Parameters<typeof commentBodyProjection>[0],
  authorPrincipal?: string,
): string[] {
  try {
    const spans = A.spans(message, ["richText"]);
    let inCodeBlock = false;
    const chunks: string[] = [];
    for (const span of spans) {
      if (span.type === "block") {
        if (!span.value?.isEmbed) inCodeBlock = markerType(span.value) === "code-block";
        chunks.push("\n");
        continue;
      }
      if (inCodeBlock) continue;
      if (span.marks?.code || span.marks?.link) chunks.push("/");
      else chunks.push(span.value);
    }
    const found = extractMentionsFromText(chunks.join(""), COMMENT_INBOX_BOUNDS.mentions);
    const seen = new Set(found);
    if (authorPrincipal && found.length < COMMENT_INBOX_BOUNDS.mentions) {
      const embeds = collectSpanMentions(spans);
      for (const { owner, slug } of embeds.agents.values()) {
        // Only a canonical handle can reach `thread.last.mentions`; the
        // recipient refuses anything else, stalling the whole push.
        if (owner !== authorPrincipal || normalizeAgentSlug(slug) !== slug || seen.has(slug))
          continue;
        seen.add(slug);
        found.push(slug);
        if (found.length >= COMMENT_INBOX_BOUNDS.mentions) break;
      }
    }
    return found;
  } catch {
    return extractMentionsFromText(
      commentBodyProjection(message).body,
      COMMENT_INBOX_BOUNDS.mentions,
    );
  }
}

/**
 * One row per thread of `commentsDoc` that has a message not deleted, newest
 * activity first:
 *
 * ```
 * {
 *   thread_id,
 *   status: "open" | "resolved",
 *   quote,          // the passage a selection thread points at, or ""
 *   opening,        // the first message's text
 *   message_count,  // messages not deleted
 *   actors,         // each writer once, oldest first, at most BOUNDS.actors
 *   last: { message_id, created_at, author, preview },
 *   participants,   // every writing account; for inboxRecipients, never sent
 *   newest,         // `last`'s createdOrder; orders the rows, never sent
 * }
 * ```
 *
 * Text is on one line and cut to BOUNDS.text. A thread's first and newest
 * messages, and the rows themselves, are in the order the messages were
 * written (model/comment-order.ts), so a reply is the newest message even
 * when its author's clock runs behind. `created_at` is that clock, for
 * display.
 * @param commentsDoc The comments document, or nothing.
 */
export function inboxThreads(commentsDoc: unknown, page?: PageDoc): InboxThread[] {
  const tables = page && commentTables(page);
  const rows: InboxThread[] = [];
  for (const [thread_id, thread] of Object.entries(commentThreads(commentsDoc))) {
    const messages = Object.entries(thread?.messages ?? {})
      .filter(([, message]) => message && !message.deletedAt)
      .map(([message_id, message]) => ({
        message_id,
        created_at: String(message.createdAt ?? ""),
        author: rowAuthor(message.author),
        order: createdOrder(message),
        message,
      }))
      .sort((a, b) => byCreated(a.order, b.order));
    const last = messages.at(-1);
    if (!last) continue;
    const actors = new Map<string, InboxAuthor>();
    const participants = new Set<string>();
    const mentioned = { users: new Set<string>(), agents: new Map() };
    for (const { author, message } of messages) {
      if (author.principal) participants.add(author.principal);
      const key = actorKey(author);
      if (!actors.has(key)) actors.set(key, author);
      try {
        collectSpanMentions(A.spans(message, ["richText"]), mentioned);
      } catch {
        // Legacy or unreadable richText produces no structured mentions.
      }
    }
    const mentionedUsers = [...mentioned.users].sort();
    const context = page && selectionContext(page, thread.target, { tables });
    const quote =
      context?.status === "attached" && context.table
        ? tableCommentPreview(context.table, context.text)
        : thread.target?.quote;
    const mentions = extractCommentMentions(last.message, last.author.principal);
    rows.push({
      thread_id,
      status: String(thread.status?.value) === "resolved" ? "resolved" : "open",
      quote: line(quote, COMMENT_INBOX_BOUNDS.text),
      opening: preview(messages[0].message),
      message_count: messages.length,
      actors: [...actors.values()].slice(0, COMMENT_INBOX_BOUNDS.actors),
      last: {
        message_id: last.message_id,
        created_at: last.created_at,
        author: last.author,
        preview: preview(last.message),
        ...(mentions.length && { mentions }),
      },
      participants: [...participants].sort(),
      ...(mentionedUsers.length && { mentionedUsers }),
      newest: last.order,
    });
  }
  return rows.sort((a, b) => byCreated(b.newest, a.newest));
}

/**
 * The accounts whose inbox holds this Page, `[{ principal, source }]`: the
 * owner as `owned`, then as `shared` each account that wrote in a thread of
 * `threads` (inboxThreads), most recent activity first.
 *
 * A participant whose member row is not a reading role is left out, as
 * searchRecipients leaves one out: the row is a revocation this record
 * holds. A Project can still admit that person (a removal row blocks the
 * organization and domain grants, never Project membership), and then they
 * read the thread on the Page and not in their inbox. Telling the two apart
 * needs the Project's access list, which the host holds only as a lease
 * that lapses and is absent after a restart; recipients read from it would
 * come and go with the lease. A participant with no member row was admitted
 * another way (a Project, an organization or a domain grant) when they
 * wrote, and the host cannot see that access lapse, so a reader of `shared`
 * rows confirms access with this host before it shows one.
 *
 * At most BOUNDS.recipients. None while the Page is not active (trashed or
 * deleted), as for searchRecipients, and none for a Page with no thread: an
 * inbox holds threads, so a Page without one reaches no Catalog.
 * @param metadata The Page's host record.
 */
export function inboxRecipients(
  metadata: import("./search-push.ts").PageMetadataLike | null | undefined,
  threads: InboxThread[],
): InboxRecipient[] {
  if (pageState(metadata) !== "active" || !threads.length || typeof metadata?.owner !== "string")
    return [];
  const members = metadata.acl?.members;

  const recipients: InboxRecipient[] = [{ principal: metadata.owner, source: "owned" }];
  const seen = new Set([metadata.owner]);
  for (const thread of threads)
    for (const principal of thread.participants) {
      if (recipients.length >= COMMENT_INBOX_BOUNDS.recipients) return recipients;
      if (seen.has(principal)) continue;
      seen.add(principal);
      const role = memberRow(members, principal)?.role;
      const revoked =
        Boolean(members && Object.hasOwn(members, principal)) &&
        (typeof role !== "string" || !READER_ROLES.has(role));
      if (!revoked) recipients.push({ principal, source: "shared" });
    }
  // Mentioned non-authors fail closed: only an explicit active direct ACL
  // member receives a push, so a forged `<User id="..." />` tag never pushes
  // comment text to an ungranted account.
  for (const thread of threads)
    for (const principal of thread.mentionedUsers ?? []) {
      if (recipients.length >= COMMENT_INBOX_BOUNDS.recipients) return recipients;
      if (seen.has(principal)) continue;
      seen.add(principal);
      const role =
        members && Object.hasOwn(members, principal) ? memberRow(members, principal)?.role : null;
      if (typeof role === "string" && READER_ROLES.has(role))
        recipients.push({ principal, source: "shared" });
    }
  return recipients;
}

/**
 * The snapshot naming a Page's rows: SHA-256 hex of the builder's version,
 * the title and every row, participants included. It identifies a replay;
 * nextPushState orders two of them.
 */
export async function inboxSnapshot({ title, threads }: { title: string; threads: InboxThread[] }) {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(JSON.stringify([COMMENT_INBOX_BUILDER_VERSION, title, threads])),
  );
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/**
 * The push for one recipient of one Page. `title` is the title as listings
 * store it (catalogTitle in worker/catalog.ts), `threads` is inboxThreads'
 * output, the revisions are search-push.ts's pushRevisions, and `state` is
 * the host's nextPushState for inboxSnapshot.
 *
 * The owner takes every thread; any other recipient takes the threads they
 * wrote in. Each row says whether the recipient is `participating`: their
 * account wrote in the thread, as its person or as its agent. An inbox
 * notifies on every reply to a thread its account takes part in, and once
 * for a thread it only holds (user-comment-inbox.ts). Past BOUNDS.threads
 * or BOUNDS.bytes the push carries the rows with the newest activity that
 * fit and says `truncated`.
 */
export function inboxPush(
  {
    pageId,
    title,
    threads,
    aclRevision,
    lifecycleRevision,
    state,
  }: {
    pageId: string;
    title: string;
    threads: InboxThread[];
    aclRevision: number;
    lifecycleRevision: number;
    state: { revision: number };
  },
  { principal, source }: InboxRecipient,
): InboxPush {
  const involved = (thread: InboxThread) =>
    thread.participants.includes(principal) || Boolean(thread.mentionedUsers?.includes(principal));
  const rows = source === "owned" ? threads : threads.filter(involved);
  const encoder = new TextEncoder();

  const sent: InboxWireThread[] = [];
  let bytes = 0;
  for (const { participants, mentionedUsers, newest: _newest, ...row } of rows) {
    if (sent.length === COMMENT_INBOX_BOUNDS.threads) break;
    const wire = {
      ...row,
      participating:
        participants.includes(principal) || Boolean(mentionedUsers?.includes(principal)),
    };
    bytes += encoder.encode(JSON.stringify(wire)).length;
    if (bytes > COMMENT_INBOX_BOUNDS.bytes) break;
    sent.push(wire);
  }
  return {
    page_id: pageId,
    title,
    acl_revision: aclRevision,
    lifecycle_revision: lifecycleRevision,
    revision: state.revision,
    truncated: sent.length < rows.length,
    threads: sent,
  };
}

/**
 * The removal for an account that held this Page and is no longer a
 * recipient, at the host's three revisions. `purged` says the Page is
 * permanently deleted, so the inbox drops its read marks too.
 */
export function inboxRemoval({
  pageId,
  aclRevision,
  lifecycleRevision,
  revision,
  purged = false,
}: {
  pageId: string;
  aclRevision: number;
  lifecycleRevision: number;
  revision: number;
  purged?: boolean;
}): InboxRemoval {
  return {
    page_id: pageId,
    acl_revision: aclRevision,
    lifecycle_revision: lifecycleRevision,
    revision,
    ...(purged && { purged: true as const }),
  };
}
