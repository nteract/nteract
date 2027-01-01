import * as A from "@automerge/automerge";
import { applyComment } from "./comments.ts";
import { commentsGenesis } from "./comments-doc.ts";

/** Tests only. A Page's comments document, as the host creates it. */
export function newCommentsDoc(uuid = crypto.randomUUID()) {
  return A.clone(commentsGenesis(uuid));
}

/** Tests only. Rewrite the first component embed in `message`'s richText to
 * `attrs`, as a raw Automerge sync can deliver an attribute the admission
 * path would refuse. */
export function corruptComponentEmbed(comments, { thread_id, message_id }, attrs) {
  const message = comments.threads[thread_id].messages[message_id];
  const spans = A.spans(message, ["richText"]);
  let at = 0;
  let found = false;
  for (const span of spans) {
    if (span.type === "block" && span.value?.isEmbed) {
      found = true;
      break;
    }
    at += span.type === "text" ? String(span.value).length : 1;
  }
  if (!found) throw new Error("no component embed in message");
  const path = ["threads", thread_id, "messages", message_id, "richText"];
  return A.change(comments, (draft) => {
    A.splice(draft, path, at, 1);
    A.splitBlock(draft, path, at, {
      parents: ["paragraph"],
      type: "component",
      attrs: { ...attrs },
      isEmbed: true,
    });
  });
}

/** Tests only. One comment action on `comments`, anchored in `page`.
 * `nativeSpans` stands in for the browser composer's draft.
 * Returns `{ comments, result }`; `comments` is the next document. */
export function comment(
  page,
  comments,
  input,
  identity = {},
  { role = "editor", nativeSpans, ...options } = {},
) {
  let result;
  const next = A.change(comments, (draft) => {
    result = applyComment(
      draft,
      input,
      { principal: "user:test", displayName: "Test", driver: "Test", ...identity },
      nativeSpans,
      { page, role, ...options },
    );
  });
  return { comments: next, result };
}
