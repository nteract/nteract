import * as A from "@automerge/automerge/slim";

export type CommentEndpoint = {
  blockId: string;
  textObjectId: string;
  relativePositionBase64: string;
};
export type CommentAnchor =
  | { kind: "block"; blockId: string; quote?: undefined }
  | {
      kind: "selection";
      anchor: CommentEndpoint;
      head: CommentEndpoint;
      cells?: true;
      quote?: string;
    };
export type CommentAuthor = {
  principal: string;
  displayName: string;
  driver: string;
  actor?: import("../types/pages.d.ts").PagesActor;
  agent?: import("../types/pages.d.ts").PagesAgentAssertion;
};
export type CommentMessage = {
  richText: string;
  bodyFormat?: "plain";
  author: CommentAuthor;
  createdAt: string;
  deletedAt: string | null;
};
export type CommentThread = {
  target: CommentAnchor;
  author: CommentAuthor;
  createdAt: string;
  status: { value: "open" | "resolved"; at: string };
  messages: Record<string, CommentMessage>;
};
export type CommentsDoc = {
  threads: Record<string, CommentThread>;
  schema?: { features?: string[] };
};

/** A Page's comments live in their own Automerge document, owned by the Page
 * Durable Object and synced beside the Page document on the same socket. Its
 * shape:
 *
 * ```
 * {
 *   threads: {
 *     [threadId]: {
 *       target: CommentAnchor,     // Automerge cursors into the Page document
 *       author: { principal, displayName, driver },
 *       createdAt: ISO string,
 *       status: { value: "open" | "resolved", at: ISO string },
 *       messages: {
 *         [messageId]: {
 *           richText: rich text,   // the editor's spans, as a Page body holds
 *           bodyFormat?: "plain",  // written as literal text; reads return it
 *           author: { principal, displayName, driver, agent? },
 *           createdAt: ISO string,
 *           deletedAt: null | ISO string,   // soft delete
 *         },
 *       },
 *     },
 *   },
 *   schema?: { features: [...] },  // the stamp rich comment content needs
 * }
 * ```
 *
 * This is `pages.comments` format 2 (model/document-types.ts). A message's
 * `richText` is in the form a Page block's is: every node opens with its
 * marker, and only a merge leaves unmarked text (model/wordgard-doc.ts).
 * Admission refuses any other message field and spans out of the editor's
 * form (`outdated_form`, comment-authority.ts).
 *
 * A thread is the shape a thread had inside the Page document, unchanged, so
 * the migration copies it whole and every reader projects it the same way.
 * `CommentAnchor` is `{ kind: "block", blockId }` or `{ kind: "selection",
 * anchor: Endpoint, head: Endpoint, cells?: true, quote?: string }` with `Endpoint = { blockId,
 * textObjectId, relativePositionBase64 }`. Anchors resolve against the Page
 * document; the comments document never names a host or an origin.
 *
 * `author.principal` is the authenticated account. `displayName` and `driver`
 * are labels the writer supplies; they never authorize anything. `agent` is
 * `{ name?, model? }`, what a tool client said about itself when it created
 * the message (shared/client-provenance.ts bounds). It is set once, only
 * under the `comment-agent` stamp, and is never verified identity.
 * comment-authority.ts holds the per-author rules every incoming change from
 * a peer must pass.
 *
 * Room for later: a per-thread `reactions` map keyed by random IDs, each
 * `{ emoji, principal, target }`, owned by its principal. Nothing writes it in
 * this version, and the authority check refuses it until a build adds it.
 */
export const THREAD_FIELDS = Object.freeze(["target", "author", "createdAt", "status", "messages"]);
export const MESSAGE_FIELDS = Object.freeze([
  "richText",
  "bodyFormat",
  "author",
  "createdAt",
  "deletedAt",
]);
/** Fields an author may change on their own message after creating it. */
export const MESSAGE_EDITABLE = Object.freeze(["richText", "bodyFormat", "deletedAt"]);
export const THREAD_STATUSES = Object.freeze(["open", "resolved"]);
/** The schema feature a Page carries once its comments moved out. A build
 * without it would write comments into the Page document, so it opens the
 * Page read-only and the host refuses its writes. */
export const COMMENTS_FEATURE = "comments-doc";
/** The endpoints name opposite cell markers, or the same marker for one cell. */
export const COMMENT_CELLS_FEATURE = "comment-cells";
/** A selection carries a saved excerpt for display after detachment. */
export const COMMENT_QUOTE_FEATURE = "comment-quote";
export const COMMENT_QUOTE_LENGTH = 320;
/** The comments document carries this stamp once a message author holds `agent`. */
export const COMMENT_AGENT_FEATURE = "comment-agent";

/**
 * Hex of 16 bytes: the genesis actor for a comments document.
 */
function genesisActor(uuid: string): string {
  const hex = String(uuid).replaceAll("-", "").toLowerCase();
  if (!/^[0-9a-f]{32}$/.test(hex)) throw Error("Invalid comments document id");
  return hex;
}

/**
 * The comments document's first change. It is a pure function of the
 * document's id, so writing it twice stores the same change: a host that
 * crashed between creating the document and recording it in the Page record
 * creates the identical genesis again. Nothing else ever writes with this
 * actor.
 */
export function commentsGenesis(uuid: string): A.Doc<CommentsDoc> {
  return A.change(
    A.init({ actor: genesisActor(uuid) }) as A.Doc<CommentsDoc>,
    { time: 0, message: "comments document" },
    (doc) => {
      doc.threads = {};
    },
  );
}

/**
 * The thread map of a comments document, or an empty object.
 */
export function commentThreads(commentsDoc: unknown): Record<string, CommentThread> {
  const threads =
    commentsDoc && typeof commentsDoc === "object"
      ? (commentsDoc as { threads?: unknown }).threads
      : undefined;
  return threads && typeof threads === "object" && !Array.isArray(threads)
    ? (threads as Record<string, CommentThread>)
    : {};
}
