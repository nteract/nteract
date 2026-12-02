// @ts-check
import { markerType } from "../model/node-registry.mjs";
import * as A from "@automerge/automerge/slim";
import { history } from "wordgard/history";
import { GardSelection } from "wordgard/state";
import { PagesDataframe, PagesImage } from "./wordgard-model.mjs";
import {
  IMAGE_MAX_BYTES,
  IMAGE_MEDIA_TYPES,
  imageAssetUrl,
  validAssetId,
} from "../shared/image-assets.mjs";
import {
  DATAFRAME_BLOCK,
  DATASET_MAX_BYTES,
  PARQUET_MEDIA_TYPE,
  dataframeAttrs,
  isParquetFile,
  titleFromFile,
} from "../shared/dataset-assets.mjs";

/**
 * @typedef {{
 *   files?: ArrayLike<File> | Iterable<File> | null;
 *   items?: ArrayLike<{ kind: string; getAsFile(): File | null }> | Iterable<{ kind: string; getAsFile(): File | null }> | null;
 * } | null | undefined} FileTransferLike
 * @typedef {{
 *   page_id?: string;
 *   blocks?: Record<string, { richText: string; [key: string]: unknown }>;
 *   [key: string]: unknown;
 * }} ImageUploadDoc
 * @typedef {{
 *   doc: A.Doc<ImageUploadDoc>;
 *   pageId?: string;
 *   alive?: boolean;
 *   canWrite?: boolean;
 * }} ImageUploadReplica
 * @typedef {{
 *   wgToAm: Record<number, number>;
 *   amToWg: Record<number, number>;
 * }} OffsetMapLike
 * @typedef {{
 *   anchor: number;
 *   head: number;
 *   to: number;
 * }} SelectionLike
 * @typedef {{
 *   state: { readOnly?: boolean; selection: SelectionLike };
 *   dispatch: (spec: Record<string, unknown>) => unknown;
 * }} EditorLike
 * @typedef {{
 *   pageId: string;
 *   id: string;
 *   object: A.ObjID;
 *   anchor: A.Cursor | null;
 *   selection: { anchor: A.Cursor | null | undefined; head: A.Cursor | null | undefined };
 * }} ImageInsertionTarget
 * @typedef {{
 *   asset_id: string;
 *   url: string;
 *   mime_type: string;
 *   [key: string]: unknown;
 * }} UploadedPageAsset
 * @typedef {{
 *   pending: true;
 *   message: string;
 *   retryable: false;
 *   target: ImageInsertionTarget;
 *   preview: string | null;
 *   name: string;
 * }} ImageUploadPendingState
 * @typedef {(
 *   | ImageUploadPendingState
 *   | { pending: false; message: string; retryable: boolean }
 *   | null
 * )} ImageUploadState
 * @typedef {{
 *   file: File;
 *   target: ImageInsertionTarget;
 *   preview: string | null;
 *   asset?: UploadedPageAsset;
 * }} ImageUploadJob
 */

export const IMAGE_ACCEPT = IMAGE_MEDIA_TYPES.join(",");
/**
 * @param {string} id
 * @returns {["blocks", string, "richText"]}
 */
const pathFor = (id) => ["blocks", id, "richText"];
const unavailable = () =>
  Error("The insertion point changed. Choose where to add the image again.");

/**
 * @param {FileTransferLike} transfer
 * @returns {File[]}
 */
export function imageFiles(transfer) {
  const files = Array.from(transfer?.files ?? []);
  if (!files.length)
    for (const item of Array.from(transfer?.items ?? [])) {
      const file = item.kind === "file" && item.getAsFile();
      if (file) files.push(file);
    }
  return files.filter(
    (file) =>
      file.type.startsWith("image/") || /\.(png|jpe?g|webp|gif|svg|heic|avif)$/i.test(file.name),
  );
}

/** Files a Page body accepts from paste or drop: images, and Parquet
 * datasets, which land as a dataframe node. Comments take images only.
 * @param {FileTransferLike} transfer
 * @returns {File[]} */
export function uploadFiles(transfer) {
  const files = Array.from(transfer?.files ?? []);
  if (!files.length)
    for (const item of Array.from(transfer?.items ?? [])) {
      const file = item.kind === "file" && item.getAsFile();
      if (file) files.push(file);
    }
  const images = new Set(imageFiles({ files }));
  return files.filter((file) => images.has(file) || isParquetFile(file));
}

/** validateImageFile, or for a Parquet file, the dataset size limit.
 * @param {{ type: string; name: string; size: number } | null | undefined} file */
export function validateUploadFile(file) {
  if (!isParquetFile(file)) return validateImageFile(file);
  if (!file || !Number.isSafeInteger(file.size) || file.size <= 0 || file.size > DATASET_MAX_BYTES)
    throw Error("Choose a Parquet file smaller than 5 MiB.");
}

/** The checks the asset endpoint applies, run before uploading: a PNG, JPEG
 * or WebP under IMAGE_MAX_BYTES. Throws a message for people.
 * @param {{ type: string; name: string; size: number } | null | undefined} file */
export function validateImageFile(file) {
  if (
    !file ||
    (!IMAGE_MEDIA_TYPES.includes(file.type) &&
      !(
        ["", "application/octet-stream"].includes(file.type) &&
        /\.(png|jpe?g|webp)$/i.test(file.name)
      ))
  )
    throw Error("Choose a PNG, JPEG, or WebP image.");
  if (!Number.isSafeInteger(file.size) || file.size <= 0 || file.size > IMAGE_MAX_BYTES)
    throw Error("Choose an image smaller than 5 MiB.");
}

/** A native position that sticks to the character before it: text typed at the
 * position lands after the anchor, so whatever is placed there later stays
 * where it was chosen. `null` stands for the start of the text.
 *
 * Offsets are UTF-16 units. The anchor is the first unit of the character
 * before, so an astral character (a surrogate pair) is never split.
 * @param {A.Doc<ImageUploadDoc>} doc
 * @param {["blocks", string, "richText"]} path
 * @param {number} offset
 * @returns {A.Cursor | null} */
function anchorBefore(doc, path, offset) {
  if (offset <= 0) return null;
  const text = textAt(doc, path);
  const low = text.charCodeAt(offset - 1);
  const pair =
    offset >= 2 && low >= 0xdc00 && low <= 0xdfff && (text.codePointAt(offset - 2) ?? 0) > 0xffff;
  return A.getCursor(doc, path, offset - (pair ? 2 : 1), "after");
}
/** The current offset just after an `anchorBefore` anchor's character, or
 * null once that character is gone.
 * @param {A.Doc<ImageUploadDoc>} doc
 * @param {["blocks", string, "richText"]} path
 * @param {A.Cursor | null} anchor
 * @returns {number | null} */
function resolveAnchor(doc, path, anchor) {
  if (anchor === null) return 0;
  try {
    const before = A.getCursorPosition(doc, path, anchor);
    if (A.getCursor(doc, path, before, "after") !== anchor) return null;
    const point = textAt(doc, path).codePointAt(before);
    return point === undefined ? null : before + (point > 0xffff ? 2 : 1);
  } catch {
    return null;
  }
}
/**
 * @param {A.Doc<ImageUploadDoc>} doc
 * @param {["blocks", string, "richText"]} path
 * @returns {string}
 */
const textAt = (doc, path) => doc.blocks?.[path[1]]?.richText ?? "";

/** Alt text for an uploaded file: its name without the extension.
 * @param {{ name?: unknown } | null | undefined} file
 * @returns {string} */
export const imageAlt = (file) =>
  String(file?.name ?? "Image")
    .replace(/\.[^.]+$/, "")
    .slice(0, 1024);

// Capture a native cursor before opening a picker or starting a network request.
// Screen coordinates and editor offsets are not stable while peers keep editing.
//
// The insertion point and the person's selection are both anchored to the
// character before them. Typing at the paste point then goes after the pending
// image, and the uploader can tell whether the selection moved while it waited.
/**
 * @param {ImageUploadReplica} replica
 * @param {string} id
 * @param {EditorLike} editor
 * @param {OffsetMapLike | null | undefined} map
 * @param {number} [position]
 * @returns {ImageInsertionTarget}
 */
export function captureImageInsertion(
  replica,
  id,
  editor,
  map,
  position = editor.state.selection.to,
) {
  const doc = replica.doc,
    pageId = replica.pageId ?? doc?.page_id,
    offset = map?.wgToAm[position],
    block = doc?.blocks?.[id],
    object = block && A.getObjectId(block, "richText");
  if (
    !pageId ||
    !doc ||
    doc.page_id !== pageId ||
    replica.alive === false ||
    replica.canWrite === false ||
    editor.state.readOnly ||
    !block ||
    !object ||
    !Number.isSafeInteger(offset) ||
    offset === undefined ||
    offset < 0 ||
    offset > block.richText.length
  )
    throw unavailable();
  const path = pathFor(id),
    { anchor, head } = editor.state.selection;
  /** @param {number} pos */
  const native = (pos) => {
    const at = map?.wgToAm[pos];
    return at !== undefined && Number.isSafeInteger(at) ? anchorBefore(doc, path, at) : undefined;
  };
  return {
    pageId,
    id,
    object,
    anchor: anchorBefore(doc, path, offset),
    selection: { anchor: native(anchor), head: native(head) },
  };
}

/**
 * @param {A.Doc<ImageUploadDoc>} doc
 * @param {ImageInsertionTarget} target
 * @param {A.Cursor | null} anchor
 * @param {OffsetMapLike | null | undefined} map
 * @returns {number | null}
 */
function resolvePosition(doc, target, anchor, map) {
  const offset = resolveAnchor(doc, pathFor(target.id), anchor);
  if (offset === null) return null;
  const position = map?.amToWg[offset];
  return position !== undefined && Number.isSafeInteger(position) ? position : null;
}

/**
 * @param {unknown} rawReplica
 * @param {unknown} rawTarget
 * @param {unknown} rawMap
 * @returns {number}
 */
export function resolveImageInsertion(rawReplica, rawTarget, rawMap) {
  const replica = /** @type {ImageUploadReplica | null | undefined} */ (rawReplica);
  const target = /** @type {ImageInsertionTarget | null | undefined} */ (rawTarget);
  const map = /** @type {OffsetMapLike | null | undefined} */ (rawMap);
  if (!replica || !target) throw unavailable();
  const doc = replica.doc,
    block = doc?.blocks?.[target.id];
  if (
    replica.alive === false ||
    replica.canWrite === false ||
    (replica.pageId ?? doc?.page_id) !== target.pageId ||
    doc?.page_id !== target.pageId ||
    !block ||
    A.getObjectId(block, "richText") !== target.object
  )
    throw unavailable();
  const position = resolvePosition(doc, target, target.anchor, map);
  if (position === null) throw unavailable();
  return position;
}

/** Where the caret goes once a pending image is inserted at `position`.
 *
 * If the person's selection is where it was when they pasted, dropped or
 * picked the image, the caret moves to just after the image, so the next
 * keystroke follows it. If they typed or moved the caret while it uploaded,
 * the selection is theirs: return null and let the editor map it through the
 * insertion.
 * @param {unknown} replica
 * @param {unknown} target
 * @param {unknown} map
 * @param {unknown} selection
 * @param {number} position
 * @returns {((_cx: import("wordgard/state").GardSelection.Context, changes: import("wordgard/doc").ChangeSet) => GardSelection) | null} */
export function caretAfterImage(replica, target, map, selection, position) {
  if (!selectionUnmoved(replica, target, map, selection)) return null;
  return (_cx, changes) => GardSelection.cursor(changes.mapPos(position, 1));
}

/** Whether `selection` is still the one captured with `target`
 * (captureImageInsertion): the person hasn't typed or moved it since.
 * @param {unknown} rawReplica
 * @param {unknown} rawTarget
 * @param {unknown} rawMap
 * @param {unknown} rawSelection
 * @returns {boolean} */
export function selectionUnmoved(rawReplica, rawTarget, rawMap, rawSelection) {
  const replica = /** @type {ImageUploadReplica | null | undefined} */ (rawReplica);
  const target = /** @type {ImageInsertionTarget | null | undefined} */ (rawTarget);
  const map = /** @type {OffsetMapLike | null | undefined} */ (rawMap);
  const selection = /** @type {{ anchor: number; head: number } | null | undefined} */ (
    rawSelection
  );
  if (!replica || !target || !selection) return false;
  const captured = target.selection;
  if (captured?.anchor === undefined || captured?.head === undefined) return false;
  const doc = replica.doc,
    anchor = resolvePosition(doc, target, captured.anchor, map),
    head = resolvePosition(doc, target, captured.head, map);
  return anchor !== null && anchor === selection.anchor && head === selection.head;
}

/**
 * @param {string} pageId
 * @param {File} file
 * @param {AbortSignal} [signal]
 * @param {(input: string, init?: RequestInit) => Promise<Response>} [request]
 * @returns {Promise<UploadedPageAsset>}
 */
export async function uploadPageImage(pageId, file, signal, request = fetch) {
  const dataset = isParquetFile(file);
  const response = await request(`/api/pages/${encodeURIComponent(pageId)}/assets`, {
    method: "POST",
    credentials: "same-origin",
    headers: {
      "Content-Type": dataset ? PARQUET_MEDIA_TYPE : file.type || "application/octet-stream",
    },
    body: file,
    signal,
  });
  const result = /** @type {UploadedPageAsset & { error?: { message?: unknown } | string }} */ (
    await response.json()
  );
  if (!response.ok) {
    const errObj =
      result.error && typeof result.error === "object"
        ? /** @type {{ message?: unknown }} */ (result.error)
        : null;
    throw Error(
      String(errObj?.message ?? result.error ?? `Image upload failed (${response.status}).`),
    );
  }
  const assetId = result.asset_id;
  if (
    !validAssetId(assetId) ||
    result.url !== imageAssetUrl(pageId, assetId) ||
    (dataset
      ? result.mime_type !== PARQUET_MEDIA_TYPE
      : !IMAGE_MEDIA_TYPES.includes(result.mime_type))
  )
    throw Error("The server returned an invalid image reference.");
  return result;
}

/** The image leaf an uploaded image inserts at the captured cursor.
 * `count(replica, id)` reports how many copies the block holds, so the
 * uploader can confirm its one insertion landed.
 * @param {File} file
 * @param {UploadedPageAsset} asset */
function imageInsertion(file, asset) {
  const alt = imageAlt(file);
  return {
    node: PagesImage.of({ src: asset.url, alt, title: null }),
    /**
     * @param {ImageUploadReplica} replica
     * @param {string} id
     */
    count: (replica, id) =>
      A.spans(replica.doc, pathFor(id)).filter((span) => {
        if (span.type !== "block" || markerType(span.value) !== "image") return false;
        const attrs = /** @type {{ src?: unknown } | undefined} */ (span.value.attrs);
        return String(attrs?.src) === asset.url;
      }).length,
  };
}

/** The dataframe node a dataset upload inserts at the captured cursor.
 * @param {File} file
 * @param {UploadedPageAsset} asset */
function dataframeInsertion(file, asset) {
  const { title, ...attrs } = dataframeAttrs({
    src: asset.url,
    media_type: PARQUET_MEDIA_TYPE,
    title: titleFromFile(file),
  });
  /** @type {Record<string, unknown>} */
  const nodeAttrs = { ...attrs };
  // An absent title is no attr at all, as insert_node writes it.
  if (title) nodeAttrs.title = title;
  return {
    node: PagesDataframe.of(nodeAttrs),
    /**
     * @param {ImageUploadReplica} replica
     * @param {string} id
     */
    count: (replica, id) =>
      A.spans(replica.doc, pathFor(id)).filter((span) => {
        if (span.type !== "block" || markerType(span.value) !== DATAFRAME_BLOCK) return false;
        const spanAttrs = /** @type {{ src?: unknown } | undefined} */ (span.value.attrs);
        return String(spanAttrs?.src) === asset.url;
      }).length,
  };
}

// The pending File and retry state stay local. Only the completed, stable asset
// reference enters the document, through the same undoable transaction as
// typing: an image leaf, or a dataframe node for a dataset.
/**
 * @param {{
 *   replica: ImageUploadReplica;
 *   getEditor: () => EditorLike | null | undefined;
 *   getMap: () => OffsetMapLike | null | undefined;
 *   isCurrent: () => boolean;
 *   onState: (state: ImageUploadState) => void;
 *   upload?: (pageId: string, file: File, signal: AbortSignal) => Promise<UploadedPageAsset>;
 * }} options
 */
export function createImageUploader({
  replica,
  getEditor,
  getMap,
  isCurrent,
  onState,
  upload = uploadPageImage,
}) {
  let alive = true;
  /** @type {ImageUploadJob | null} */
  let job = null;
  /** @type {AbortController | null} */
  let abort = null;
  const current = () =>
    alive && isCurrent() && replica.alive !== false && replica.canWrite !== false;
  // A data: URL of the chosen file shows it at the insertion point while it
  // uploads (the page CSP allows data: images, not blob:). Dropped when the
  // job ends; the page then shows the stored asset.
  /** @param {ImageUploadJob | null} attempt */
  const release = (attempt) => {
    if (attempt) attempt.preview = null;
  };
  /** @param {File} file */
  const uploading = (file) => (isParquetFile(file) ? "Uploading dataset…" : "Uploading image…");
  /** @param {ImageUploadJob} attempt */
  const readPreview = (attempt) => {
    if (typeof FileReader !== "function" || isParquetFile(attempt.file)) return;
    const reader = new FileReader();
    reader.onload = () => {
      if (job !== attempt || !abort || typeof reader.result !== "string") return;
      attempt.preview = reader.result;
      onState({
        pending: true,
        message: uploading(attempt.file),
        retryable: false,
        target: attempt.target,
        preview: attempt.preview,
        name: String(attempt.file?.name ?? ""),
      });
    };
    reader.readAsDataURL(attempt.file);
  };
  const cancel = () => {
    abort?.abort();
    abort = null;
    release(job);
    job = null;
    if (alive) onState(null);
  };
  /** @param {ImageUploadJob} attempt */
  async function run(attempt) {
    if (!current() || job !== attempt) return;
    const controller = new AbortController();
    abort = controller;
    onState({
      pending: true,
      message: uploading(attempt.file),
      retryable: false,
      target: attempt.target,
      preview: attempt.preview ?? null,
      name: String(attempt.file?.name ?? ""),
    });
    try {
      validateUploadFile(attempt.file);
      resolveImageInsertion(replica, attempt.target, getMap());
      const asset = await upload(attempt.target.pageId, attempt.file, controller.signal);
      if (controller.signal.aborted || !current() || job !== attempt) return;
      attempt.asset = asset;
      const editor = getEditor();
      if (!editor || editor.state.readOnly) throw unavailable();
      const position = resolveImageInsertion(replica, attempt.target, getMap());
      const dataset = isParquetFile(attempt.file);
      const insertion = dataset
        ? dataframeInsertion(attempt.file, asset)
        : imageInsertion(attempt.file, asset);
      const count = () => insertion.count(replica, attempt.target.id);
      const before = count();
      editor.dispatch({
        changes: { from: position, insert: [insertion.node], fit: true },
        // A dataframe is a block; the caret stays where the person left it.
        selection:
          (!dataset &&
            caretAfterImage(replica, attempt.target, getMap(), editor.state.selection, position)) ||
          undefined,
        userEvent: dataset ? "input.dataframe" : "input.image",
        annotations: history.isolate.of(true),
      });
      // The editor reports rejected canonical writes through its exception sink.
      // Do not silently clear upload status if that transaction was rolled back.
      if (count() !== before + 1)
        throw Error(
          `The ${dataset ? "dataset" : "image"} uploaded but wasn't inserted. Choose its position again.`,
        );
      job = null;
      abort = null;
      onState(null);
      release(attempt);
    } catch (error) {
      if (controller.signal.aborted || !alive || job !== attempt) return;
      // Once dispatch may have run, require a new placement rather than risking
      // a duplicate insertion after an ambiguous editor failure.
      let retryable = current() && !attempt.asset;
      try {
        validateUploadFile(attempt.file);
        resolveImageInsertion(replica, attempt.target, getMap());
      } catch {
        retryable = false;
      }
      abort = null;
      const err = /** @type {{ message?: unknown } | null | undefined} */ (error);
      onState({
        pending: false,
        message: String(err?.message ?? "Image upload failed.").slice(0, 240),
        retryable,
      });
    }
  }
  return {
    /**
     * @param {readonly File[]} files
     * @param {ImageInsertionTarget} target
     */
    start(files, target) {
      if (!current()) return;
      if (abort) return;
      if (files.length !== 1) {
        job = null;
        onState({ pending: false, message: "Add one file at a time.", retryable: false });
        return;
      }
      release(job);
      job = { file: files[0], target, preview: null };
      const running = run(job);
      try {
        validateUploadFile(files[0]);
        readPreview(job);
      } catch {}
      return running;
    },
    retry() {
      if (job && !job.asset && !abort) return run(job);
    },
    cancel,
    destroy() {
      alive = false;
      cancel();
    },
  };
}
