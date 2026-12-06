// What an edit_page refusal adds to its answer: why it was refused and which
// operation refused it (model/edit-refusals.ts). errorResponse (auth.ts)
// spreads these fields into the answer it writes.
import { ADDRESS_PATTERN, MAX_ADDRESS } from "../model/address-shape.ts";
import { refusalReason } from "../model/edit-refusals.ts";

export type EditRefusalLocation = {
  index?: unknown;
  op?: unknown;
  field?: unknown;
  node_id?: unknown;
};
export type EditRefusalErrorLike = {
  status?: unknown;
  code?: unknown;
  editAt?: EditRefusalLocation | null;
  editReason?: unknown;
};
export type EditRefusalFields = {
  error_reason?: string;
  edit_index?: number;
  op?: string;
  field?: string;
  node_id?: string;
};

/** Codes whose refusal names the operation it came from. */
export const OPERATION_REFUSAL_CODES = Object.freeze([
  "invalid_edit_selector",
  "node_not_found",
  "wrong_address_kind",
  "nodes_would_join",
  "invalid_delete",
  "invalid_replace",
  "invalid_move",
  "table_column_mismatch",
]);

const TOKEN = /^[a-z][a-z0-9_]{0,63}$/;

const token = (value: unknown): value is string => typeof value === "string" && TOKEN.test(value);

/**
 * The fields `error`'s answer adds, or null: `error_reason` on an
 * invalid_edit_selector refusal, and on a refusal from inside a batch its
 * `edit_index` (zero-based in `operations`), `op`, and where known `field`
 * and the operation's `node_id`. Each is a token, an index or an id-shaped
 * address of bounded length, so no message, title or matched text reaches
 * the answer through them.
 */
export function editRefusalFields(error: unknown): EditRefusalFields | null {
  if (!error || typeof error !== "object") return null;
  const candidate = error as EditRefusalErrorLike;
  const status = typeof candidate.status === "number" ? candidate.status : 500;
  if (
    status >= 500 ||
    typeof candidate.code !== "string" ||
    !OPERATION_REFUSAL_CODES.includes(candidate.code)
  )
    return null;
  const at = candidate.editAt;
  const editIndex = typeof at?.index === "number" && Number.isSafeInteger(at.index) ? at.index : -1;

  const fields: EditRefusalFields = {
    ...(candidate.code === "invalid_edit_selector" && { error_reason: refusalReason(candidate) }),
    ...(editIndex >= 0 && {
      edit_index: editIndex,
      ...(token(at?.op) && { op: at.op }),
      ...(token(at?.field) && { field: at.field }),
      ...(typeof at?.node_id === "string" &&
        at.node_id.length <= MAX_ADDRESS &&
        ADDRESS_PATTERN.test(at.node_id) && { node_id: at.node_id }),
    }),
  };
  return Object.keys(fields).length ? fields : null;
}
