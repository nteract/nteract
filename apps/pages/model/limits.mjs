// @ts-check
import * as A from "@automerge/automerge";

// Per-change and whole-history budgets, measured over the document's Automerge
// changes. The browser's sync client enforces them, and the host checks them
// before it records an intent.
export const BACKEND_LIMITS = Object.freeze({
  maxRecordBytes: 900 * 1024,
  maxSnapshotBytes: 16 * 1024 * 1024,
});
export const MAX_STORED_BYTES = 1_900_000;
/**
 * @param {string} value
 * @returns {number}
 */
const encodedSize = (value) => new TextEncoder().encode(value).byteLength;
/**
 * @param {string} message
 * @returns {never}
 */
const tooLarge = (message) => {
  throw Object.assign(new Error(message), { status: 413 });
};

/**
 * @param {string} key
 * @param {number} byteLength
 * @returns {void}
 */
export function assertStoredSize(key, byteLength) {
  if (encodedSize(key) + byteLength > MAX_STORED_BYTES)
    tooLarge("This prototype limits each stored value and key to 1,900,000 bytes");
}

// Check the document's changes against BACKEND_LIMITS before creating a
// replayable API intent. Otherwise an oversized change would fail on every
// recovery attempt.
/**
 * @param {A.Doc<unknown>} doc
 * @returns {void}
 */
export function assertDocumentLimits(doc) {
  for (const change of A.getAllChanges(doc)) {
    if (change.byteLength + 512 > BACKEND_LIMITS.maxRecordBytes)
      tooLarge("This prototype limits each history record to 900 KiB");
  }
  // Measure compacted storage (what the host persists on compaction and gates
  // in plain sync), not raw per-change headers which inflate small edits ~16x.
  if (A.save(doc).byteLength > BACKEND_LIMITS.maxSnapshotBytes)
    tooLarge("This prototype limits document history to 16 MiB");
}

/**
 * @param {string} key
 * @param {readonly { readonly byteLength: number }[]} binaries
 * @param {unknown} metadata
 * @returns {void}
 */
export function assertIntentSize(key, binaries, metadata) {
  // Host intents use binary typed arrays. Reserve ample space for structured-clone tags and object/array bookkeeping.
  const bytes = binaries.reduce((size, value) => size + value.byteLength + 64, 4096);
  assertStoredSize(key, bytes + encodedSize(JSON.stringify(metadata)));
}
