// @ts-check
/**
 * @typedef {{ recovery_kind?: string; [key: string]: unknown }} RecoveryRecordLike
 * @typedef {{ key: "recovery-copies" | "local-draft"; label: string; run: () => void }} RecoveryDownloadAction
 * @typedef {
 *   | { name: "idle" }
 *   | { name: "capturing"; id: string }
 *   | { name: "persisting"; id: string; copy: unknown }
 *   | { name: "archived"; id: string; record: unknown }
 *   | { name: "failed"; id: string; copy?: unknown; error: string }
 * } RecoveryCaptureState
 * @typedef {
 *   | { type: "save"; id: string }
 *   | { type: "captured"; id?: string; copy: unknown }
 *   | { type: "persisted"; id?: string; record: unknown }
 *   | { type: "failed"; id?: string; error: string }
 * } RecoveryCaptureEvent
 */

// Capture has no replacement effect. A retry after an uncertain write uses
// the same immutable copy and id; the archive reconciles that id atomically.
/** @type {Readonly<RecoveryCaptureState>} */
export const RECOVERY_INITIAL = Object.freeze({ name: "idle" });

// Capture and retirement archives have independent ordering. When captures
// exist, offer every copy rather than suggesting one is the latest draft.
/**
 * @template {RecoveryRecordLike} R
 * @param {readonly R[]} records
 * @param {(record: R | undefined, options?: { bundle?: boolean }) => void} download
 * @returns {RecoveryDownloadAction | undefined}
 */
export function recoveryDownloadAction(records, download) {
  if (!records.length) return;
  if (records.some((record) => record.recovery_kind === "capture"))
    return {
      key: "recovery-copies",
      label: "Download recovery copies",
      run: () => download(undefined, { bundle: true }),
    };
  return {
    key: "local-draft",
    label: "Download previous local draft",
    run: () => download(records.at(-1)),
  };
}

/**
 * @param {RecoveryCaptureState} state
 * @param {RecoveryCaptureEvent} event
 * @returns {RecoveryCaptureState}
 */
export function recoveryCaptureStep(state, event) {
  if (event.type === "save") {
    if (state.name === "capturing" || state.name === "persisting") return state;
    if (state.name === "failed" && state.copy)
      return { name: "persisting", id: state.id, copy: state.copy };
    return { name: "capturing", id: event.id };
  }
  if (state.name === "idle" || event.id !== state.id) return state;
  if (event.type === "captured" && state.name === "capturing")
    return { name: "persisting", id: state.id, copy: event.copy };
  if (event.type === "persisted" && state.name === "persisting")
    return { name: "archived", id: state.id, record: event.record };
  if (event.type === "failed" && (state.name === "capturing" || state.name === "persisting"))
    return { ...state, name: "failed", error: event.error };
  return state;
}

/**
 * @template [Copy=unknown]
 * @template [Record=unknown]
 */
export class RecoveryCapture {
  /** @type {RecoveryCaptureState} */
  state = RECOVERY_INITIAL;
  /**
   * @param {{
   *   capture: (id: string) => Copy;
   *   persist: (copy: Copy) => Promise<Record>;
   *   changed?: () => void;
   * }} options
   */
  constructor({ capture, persist, changed = () => {} }) {
    this.capture = capture;
    this.persist = persist;
    this.changed = changed;
  }
  /** @param {RecoveryCaptureEvent} event */
  dispatch(event) {
    this.state = recoveryCaptureStep(this.state, event);
    this.changed();
  }
  /** @returns {Promise<Record | undefined>} */
  async save() {
    if (this.state.name === "capturing" || this.state.name === "persisting") return;
    this.dispatch({ type: "save", id: crypto.randomUUID() });
    if (this.state.name !== "capturing" && this.state.name !== "persisting") return;
    const { id } = this.state;
    try {
      if (this.state.name === "capturing") {
        // Synchronous: Page, comments and drafts share one JavaScript turn.
        const copy = this.capture(id);
        this.dispatch({ type: "captured", id, copy });
      }
      if (this.state.name !== "persisting") return;
      const copy = /** @type {Copy} */ (this.state.copy);
      const record = await this.persist(copy);
      this.dispatch({ type: "persisted", id, record });
      return record;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.dispatch({ type: "failed", id, error: message });
      throw error;
    }
  }
}
