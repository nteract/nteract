import { interpretAsDocumentId } from "./automerge-url.ts";

/**
 * Naming the documents a Page's host derives from the Page ID: its comments
 * document, its sources document and each of its views. The host and the
 * viewer both import this module, so a viewer that finds a view's id in the
 * Page body derives the same document id the host serves.
 *
 * Each is named by a deployment-relative UUID. There is no hostname and no
 * origin: these documents belong to the deployment that holds the Page. The
 * UUID is derived from the Page ID and the document's label, so a host that
 * creates the document, crashes, and creates it again gets the same document,
 * and its deterministic genesis (model/comments-doc.ts,
 * model/sources-doc.ts, model/view-doc.ts) stores the same first change.
 *
 * The Page record names the comments document's UUID as `comments_doc`. A
 * Page record written without the field by a racing update still finds the
 * same document next time. The sources and view documents' UUIDs are not
 * stored: the record names the `pages.sources` type once that document
 * exists, and the host lists its views under `host/view/`
 * (worker/index.ts).
 */

const hex = (bytes: Uint8Array) =>
  Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");

/**
 * The UUID of the document `label` derives for a Page: SHA-256 of the label
 * and the Page ID, shaped as a version 4 UUID. `pageId` may carry further
 * `\0`-separated parts, as a view's does.
 */
export async function derivedDocUuid(label: string, pageId: string): Promise<string> {
  const digest = new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${label}\0${pageId}`)),
  );
  const bytes = digest.slice(0, 16);
  // The UUID always has 16 bytes.
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const value = hex(bytes);
  return `${value.slice(0, 8)}-${value.slice(8, 12)}-${value.slice(12, 16)}-${value.slice(16, 20)}-${value.slice(20)}`;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/**
 * The Automerge Repo document ID for a derived document's UUID.
 */
export function derivedDocumentId(uuid: string) {
  const text = String(uuid);
  if (!UUID.test(text)) throw Error("Invalid derived document id");
  const pairs = text.replaceAll("-", "").match(/../g);
  if (!pairs) throw Error("Invalid derived document id");
  return interpretAsDocumentId(Uint8Array.from(pairs, (pair) => parseInt(pair, 16)));
}

/** The label the comments document's UUID derives from. */
export const COMMENTS_LABEL = "pages-comments";
/** The label the sources document's UUID derives from. */
export const SOURCES_LABEL = "pages-sources";
/** The label the shared view state document's UUID derives from. */
export const STATE_LABEL = "pages-state";
/** The label a live table document's UUID derives from, with its table id. */
export const TABLE_LABEL = "pages-table";
/** The label a view document's UUID derives from, with its view id. */
export const VIEW_LABEL = "pages-view";

/**
 * The sources document UUID for a Page.
 */
export const sourcesDocUuid = (pageId: string) => derivedDocUuid(SOURCES_LABEL, pageId);

/**
 * The shared view state document UUID for a Page.
 */
export const stateDocUuid = (pageId: string) => derivedDocUuid(STATE_LABEL, pageId);

/**
 * The Automerge Repo document ID of a Page's shared view state document.
 */
export const stateDocumentId = async (pageId: string) =>
  derivedDocumentId(await stateDocUuid(pageId));

/**
 * The UUID of view `viewId`'s document on a Page: the hash of
 * `pages-view\0<pageId>\0<viewId>`.
 */
export const viewDocUuid = (pageId: string, viewId: string) =>
  derivedDocUuid(VIEW_LABEL, `${pageId}\0${viewId}`);

/**
 * The Automerge Repo document ID of view `viewId` on a Page.
 */
export const viewDocumentId = async (pageId: string, viewId: string) =>
  derivedDocumentId(await viewDocUuid(pageId, viewId));

/**
 * The UUID of live table `tableId`'s document on a Page: the hash of
 * `pages-table\0<pageId>\0<tableId>`.
 */
export const tableDocUuid = (pageId: string, tableId: string) =>
  derivedDocUuid(TABLE_LABEL, `${pageId}\0${tableId}`);

/**
 * The Automerge Repo document ID of live table `tableId` on a Page.
 */
export const tableDocumentId = async (pageId: string, tableId: string) =>
  derivedDocumentId(await tableDocUuid(pageId, tableId));
