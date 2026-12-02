import { exceptionMessage } from "./error-message.ts";
export type RecoveryRecordLike = { recovery_kind?: string; [key: string]: unknown };
export type RecoveryDownloadAction = {
  key: "recovery-copies" | "local-draft";
  label: string;
  run: () => void;
};
export type RecoveryCaptureState<Copy = unknown, Record = unknown> =
  | { name: "idle" }
  | { name: "capturing"; id: string }
  | { name: "persisting"; id: string; copy: Copy }
  | { name: "archived"; id: string; record: Record }
  | { name: "failed"; id: string; copy?: Copy; error: string };
export type RecoveryCaptureEvent<Copy = unknown, Record = unknown> =
  | { type: "save"; id: string }
  | { type: "captured"; id?: string; copy: Copy }
  | { type: "persisted"; id?: string; record: Record }
  | { type: "failed"; id?: string; error: string };

// Capture has no replacement effect. A retry after an uncertain write uses
// the same immutable copy and id; the archive reconciles that id atomically.

export const RECOVERY_INITIAL: Readonly<{ name: "idle" }> = Object.freeze({ name: "idle" });

// Capture and retirement archives have independent ordering. When captures
// exist, offer every copy rather than suggesting one is the latest draft.

export function recoveryDownloadAction<R extends RecoveryRecordLike>(
  records: readonly R[],
  download: (record: R | undefined, options?: { bundle?: boolean }) => void,
): RecoveryDownloadAction | undefined {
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

export function recoveryCaptureStep<Copy, Record>(
  state: RecoveryCaptureState<Copy, Record>,
  event: RecoveryCaptureEvent<Copy, Record>,
): RecoveryCaptureState<Copy, Record> {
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

export class RecoveryCapture<Copy = unknown, Record = unknown> {
  declare capture;
  declare persist;
  declare changed;

  state: RecoveryCaptureState<Copy, Record> = RECOVERY_INITIAL;

  constructor({
    capture,
    persist,
    changed = () => {},
  }: {
    capture: (id: string) => Copy;
    persist: (copy: Copy) => Promise<Record>;
    changed?: () => void;
  }) {
    this.capture = capture;
    this.persist = persist;
    this.changed = changed;
  }

  dispatch(event: RecoveryCaptureEvent<Copy, Record>) {
    this.state = recoveryCaptureStep(this.state, event);
    this.changed();
    return this.state;
  }

  async save(): Promise<Record | undefined> {
    if (this.state.name === "capturing" || this.state.name === "persisting") return;
    let state = this.dispatch({ type: "save", id: crypto.randomUUID() });
    if (state.name !== "capturing" && state.name !== "persisting") return;
    const { id } = state;
    try {
      if (state.name === "capturing") {
        // Synchronous: Page, comments and drafts share one JavaScript turn.
        const copy = this.capture(id);
        state = this.dispatch({ type: "captured", id, copy });
      }
      if (state.name !== "persisting") return;
      const copy = state.copy;
      const record = await this.persist(copy);
      this.dispatch({ type: "persisted", id, record });
      return record;
    } catch (error) {
      const message = exceptionMessage(error);
      this.dispatch({ type: "failed", id, error: message });
      throw error;
    }
  }
}
