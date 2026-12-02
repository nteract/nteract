import type { Doc } from "@automerge/automerge";
import type { PageDoc } from "../types/pages.d.ts";
import { isMap } from "../model/view-record.ts";

// Of this host's registered document kinds only the Page owns a blocks map.
// Draft registration checks each block, and sync admission checks changed blocks.
function isPageDocument(doc: Doc<Record<string, unknown>>): doc is Doc<PageDoc> {
  return isMap(doc.blocks);
}

export function pageDocument(doc: Doc<Record<string, unknown>>): Doc<PageDoc> {
  if (!isPageDocument(doc)) throw new Error("Expected a Page document");
  return doc;
}

type CommentsDoc = import("../model/comments-doc.ts").CommentsDoc;
type ViewDoc = import("../model/view-doc.ts").ViewDocument;

function isCommentsDoc(doc: Record<string, unknown>): doc is CommentsDoc {
  return isMap(doc.threads);
}
export function commentsDocument(doc: Record<string, unknown>) {
  if (!isCommentsDoc(doc)) throw new Error("Expected a comments document");
  return doc;
}

function isViewDoc(doc: Record<string, unknown>): doc is ViewDoc {
  return typeof doc.spec === "string" && isMap(doc.data);
}
export function viewDocument(doc: Record<string, unknown>) {
  if (!isViewDoc(doc)) throw new Error("Expected a view document");
  return doc;
}
