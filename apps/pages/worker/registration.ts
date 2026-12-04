import * as A from "@automerge/automerge";
import { documentIdToBinary } from "../shared/automerge-url.ts";
import { BLOCK_KEYS, validBlockFields, noteShapeRefusal } from "../model/block-shape.ts";
import { assertDocumentLimits } from "../model/limits.ts";
import { validateRich } from "../model/richtext-spans.ts";
import { requireSupportedSchema } from "../model/schema-features.ts";
import { commentsMigrated } from "../model/comments.ts";
import { STORED_FORM_UNSUPPORTED, storedFormUnsupported } from "../model/stored-form.ts";
import { HttpError } from "./auth.ts";

export type PagesCompactIdentity = import("../types/pages.d.ts").PagesCompactIdentity;
export type PageDoc = import("../types/pages.d.ts").PageDoc;

export const validPageId = (id: unknown): id is string =>
  typeof id === "string" &&
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id);
// A stored block holds exactly BLOCK_KEYS; its id is its key in `blocks`.

const map = (value: unknown): value is Record<string, unknown> =>
  Boolean(value && typeof value === "object" && !Array.isArray(value));

/**
 * Validate the immutable bootstrap, never a replacement for an existing Page.
 * Authorization and ownership are host metadata outside this document. A fresh
 * bootstrap has no comments; later edits arrive through native sync, and comments
 * through the Page's comments document.
 */
export function readRegistration(args: unknown): {
  doc: A.Doc<PageDoc>;
  bytes: Uint8Array<ArrayBuffer>;
} {
  requireRegistrationAccount(args);
  if (!map(args) || !validPageId(args.page_id)) throw new HttpError(400, "Invalid page_id");
  // Native 32-byte and legacy 16-byte base58check IDs fit in 50 characters. Bound decoding
  // before the base58 quadratic loop, and normalize malformed input to 400.
  if (typeof args.document_id !== "string" || !args.document_id || args.document_id.length > 50)
    throw new HttpError(400, "Invalid document_id");

  let nativeId: Uint8Array | undefined;
  try {
    nativeId = documentIdToBinary(args.document_id);
  } catch {}
  if (!nativeId || ![16, 32].includes(nativeId.byteLength))
    throw new HttpError(400, "Invalid document_id");
  if (typeof args.title !== "string" || args.title.length > 500)
    throw new HttpError(400, "Invalid title");
  // The draft's local storage, as viewers name it. Every Page syncs with
  // plain Automerge sync whatever it says.
  if (
    args.record_storage !== undefined &&
    args.record_storage !== "native" &&
    args.record_storage !== "automerge"
  )
    throw new HttpError(400, "Invalid record_storage");
  const source = args.initial_snapshot_base64;
  if (
    typeof source !== "string" ||
    !source ||
    source.length % 4 ||
    !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(source)
  )
    throw new HttpError(400, "Invalid initial_snapshot_base64");
  if (source.length > 1024 * 1024) throw new HttpError(413, "Initial snapshot is too large");

  let doc: A.Doc<PageDoc> | undefined;
  try {
    const encoded = atob(source);
    if (btoa(encoded) !== source) throw Error("Noncanonical base64");
    const bytes = Uint8Array.from(encoded, (value) => value.charCodeAt(0));
    doc = A.load(bytes);
    if (
      doc.page_id !== args.page_id ||
      doc.title !== args.title ||
      !map(doc.blocks) ||
      doc.comments !== undefined
    )
      throw Error("Invalid Page bootstrap");
    // A draft from a newer build can use features this host can't express.
    // Check the stamp before validating content against this build's schema,
    // so a future mark is refused as a feature, not as a malformed snapshot.
    requireSupportedSchema(doc);
    // A draft's comments live in their own document, which its stamp says.
    // A draft from a build before that is in a form this build doesn't read.
    if (!commentsMigrated(doc)) throw storedFormUnsupported("this draft Page");
    const invalidNote = noteShapeRefusal(A.getBackend(doc), Object.keys(doc));
    if (invalidNote) throw Error(invalidNote.message);
    for (const [id, block] of Object.entries(doc.blocks)) {
      if (
        !validPageId(id) ||
        !map(block) ||
        Object.keys(block).length !== BLOCK_KEYS.length ||
        !BLOCK_KEYS.every((key) => Object.hasOwn(block, key)) ||
        !validBlockFields(block)
      )
        throw Error("Invalid Page block");
      validateRich(block);
    }
    if (!Object.keys(doc.blocks).length) throw Error("Page bootstrap needs a block");
    assertDocumentLimits(doc);
    return { doc, bytes };
  } catch (error) {
    if (doc) A.free(doc);
    const err =
      error && typeof error === "object"
        ? (error as { status?: unknown; code?: unknown; message?: unknown; details?: unknown })
        : null;
    if (err?.status === 413) throw error;
    if (err?.code === "unsupported_schema_feature")
      throw Object.assign(
        new HttpError(
          409,
          typeof err.message === "string" ? err.message : "Unsupported schema feature",
          err.code,
        ),
        { details: err.details },
      );
    if (err?.code === STORED_FORM_UNSUPPORTED)
      throw new HttpError(
        409,
        typeof err.message === "string" ? err.message : "Unsupported stored form",
        err.code,
      );
    throw new HttpError(400, "Invalid initial Page snapshot");
  }
}

// This assertion binds an offline draft to its original authenticated account.
// It cannot grant access: host ownership still comes only from the credential.

export function requireRegistrationAccount(
  args: unknown,
  identity?: Partial<PagesCompactIdentity> | null | undefined,
) {
  const expected = map(args) ? args.expected_principal : undefined;
  if (typeof expected !== "string" || !expected || expected.length > 1024)
    throw new HttpError(400, "expected_principal is required");
  if (identity && expected !== identity.principal)
    throw new HttpError(403, "Sign in with this Page's original account to register it");
}
