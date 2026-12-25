// Why an edit_page refusal was refused, and which operation refused it.
//
// A refusal coded invalid_edit_selector carries one reason from
// EDIT_REFUSAL_REASONS. The reason is a fixed token, so the usage log and
// the failure table can count it without keeping the message, an id, a
// title or matched text. A refusal with no reason of its own reads as
// "other".
//
// A refusal from inside a batch also names the operation it came from:
// its position in `operations`, its op, and where the throw site knows it
// the field it was about.

/** Every reason an invalid_edit_selector refusal can carry. */
export const EDIT_REFUSAL_REASONS = Object.freeze([
  // match_text (with its context and node scope) matched nothing, or the
  // occurrence named doesn't exist.
  "match_zero",
  // match_text matched more than once where one match is required, or more
  // than an operation may address.
  "match_many",
  // The match crosses a top-level node or cuts a character in two.
  "match_boundary",
  // The operation names a field it doesn't take.
  "field_unexpected",
  // A field it takes is missing, of the wrong type or out of range.
  "field_invalid",
  // set_node without match_text on a node that isn't a dataframe.
  "set_node_needs_match",
  // set_node's type or attribute doesn't apply to the node match_text is in.
  "node_type_mismatch",
  // conflict_scope target with operations other than the passage ones.
  "target_scope_ops",
  // conflict_scope target without a revision from a Page read.
  "revision_required",
  // An id that isn't an address read_page gives.
  "address_malformed",
  // replacement_markdown that isn't inline Markdown on one line.
  "inline_markdown",
  // The batch's in-place inserts read too much block text.
  "in_place_budget",
  // The batch writes formatting on too many ranges.
  "mark_budget",
  // format_match or replacement_markdown on text inside a code block.
  "code_block",
  // The batch itself: too many operations, one that isn't an object, the
  // same image set twice.
  "batch_invalid",
  // An earlier operation in the batch changed the occurrence a later one
  // names.
  "batch_overlap",
  // An op name no operation has.
  "op_unknown",
  // column did not match any header cell in the target table.
  "column_not_found",
  // column matched more than one header cell in the target table.
  "column_ambiguous",
  // A table row is wider than its header row; repair with replace_nodes on the table.
  "ragged_table",
  // A row operation on a table with no key column.
  "table_not_keyed",
  // Several rows of a keyed table have the key a row operation names.
  "row_key_duplicate",
  // patch_rows names a key no row has.
  "row_not_found",
  "other",
]);

export type EditRefusalReason = (typeof EDIT_REFUSAL_REASONS)[number];
export type EditRefusalLocation = {
  index: number;
  op?: unknown;
  field?: string;
  node_id?: unknown;
};
export type EditRefusalMeta = {
  editReason?: EditRefusalReason;
  editField?: string;
  editAt?: EditRefusalLocation;
};
export type EditRefusalError = Error & EditRefusalMeta;

/**
 * A refusal with `message`, for `reason` (one of EDIT_REFUSAL_REASONS).
 * `field` names the operation's field it is about, when the site knows.
 * The code is left to the caller: one with none becomes
 * invalid_edit_selector where edit_page answers.
 */
export const refused = (
  reason: EditRefusalReason,
  message: string,
  field?: string,
): EditRefusalError =>
  Object.assign(Error(message), { editReason: reason }, field ? { editField: field } : undefined);

/**
 * The reason `error` carries, or "other". Never the message.
 */
export const refusalReason = (error: unknown): EditRefusalReason => {
  const reason =
    error && typeof error === "object" ? (error as { editReason?: unknown }).editReason : undefined;
  return typeof reason === "string" && (EDIT_REFUSAL_REASONS as readonly string[]).includes(reason)
    ? (reason as EditRefusalReason)
    : "other";
};

/**
 * Name operation `op`, at `index` in its batch, as where `error` came from.
 * The first operation named is kept, so an outer catch never renames it.
 */
export function atOperation<T>(
  error: T,
  index: number,
  op: { op?: unknown; node_id?: unknown } | null | undefined,
): T {
  if (error && typeof error === "object") {
    const meta = error as EditRefusalMeta;
    if (!meta.editAt)
      meta.editAt = { index, op: op?.op, field: meta.editField, node_id: op?.node_id };
  }
  return error;
}

/**
 * `target`, a refusal that replaces `source`, with the reason, field and
 * operation `source` carries.
 */
export const withRefusal = <T extends object>(
  target: T,
  source: EditRefusalMeta | null | undefined,
): T & EditRefusalMeta =>
  Object.assign(
    target,
    source?.editReason !== undefined ? { editReason: source.editReason } : undefined,
    source?.editField !== undefined ? { editField: source.editField } : undefined,
    source?.editAt !== undefined ? { editAt: source.editAt } : undefined,
  );

/**
 * The index of the first of `operations` that `check([op])` refuses on its
 * own, or -1. For a check that judges each operation by itself, in order,
 * that is the operation that refused the whole batch.
 */
export function refusingOperation<T>(
  operations: readonly T[],
  check: (ops: [T]) => unknown,
): number {
  return operations.findIndex((op) => {
    try {
      check([op]);
      return false;
    } catch {
      return true;
    }
  });
}

/**
 * `run()`, with any refusal it throws named as operation `op` at `index`.
 */
export function forOperation<T>(
  index: number,
  op: { op?: unknown; node_id?: unknown } | null | undefined,
  run: () => T,
): T {
  try {
    return run();
  } catch (error) {
    throw atOperation(error, index, op);
  }
}
