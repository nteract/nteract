// @ts-check
// Interprets boot-preview-machine.mjs: the read-only preview a Page route may
// show while the editor loads, for this page load and the account the host
// authenticated for it.
import { bootPreviewMachine } from "./boot-preview-machine.mjs";
import { Store } from "./store.mjs";

/**
 * @typedef {import("./boot-preview-machine.mjs").BootPreviewData} BootPreviewData
 * @typedef {import("./boot-preview-machine.mjs").BootPreviewState} BootPreviewState
 * @typedef {import("./boot-preview-machine.mjs").BootPreviewEvent} BootPreviewEvent
 * @typedef {{
 *   answer: Promise<{ ok?: boolean; principal?: unknown; preview?: unknown } | null | undefined>;
 *   onInvalidate: (listener: () => void) => () => void;
 * }} EarlyConnectPreview
 */

/** Whether a value has the shape model/page-preview.mjs produces.
 * @param {unknown} value
 * @returns {value is BootPreviewData}
 */
export function isPagePreview(value) {
  if (!value || typeof value !== "object") return false;
  const record = /** @type {Record<string, unknown>} */ (value);
  return (
    typeof record.title === "string" &&
    Array.isArray(record.blocks) &&
    record.blocks.every((block) => {
      if (!block || typeof block !== "object") return false;
      const entry = /** @type {Record<string, unknown>} */ (block);
      return typeof entry.id === "string" && Array.isArray(entry.content);
    })
  );
}

/** The preview the shell may show, or null. Beside the machine's own state it
 * checks the route and account the shell is about to render, so a frame drawn
 * between a change and its event can't show a stale preview.
 * @param {BootPreviewState} state
 * @param {{ pageId: string | null | undefined; principal: string | null | undefined }} current
 * @returns {BootPreviewData | null}
 */
export function visiblePreview(state, { pageId, principal }) {
  return state.name === "shown" && state.pageId === pageId && state.principal === principal
    ? state.preview
    : null;
}

export class BootPreview {
  /** @type {Store<BootPreviewState>} */
  store = new Store(bootPreviewMachine.initial);
  /** @type {(() => void)[]} */
  #releases = [];

  /** Start the preview of `pageId` from the head script's request:
   * `early` is earlyConnectAnswer's `{ answer, onInvalidate }`, or null when
   * there is none.
   * @param {string} pageId
   * @param {EarlyConnectPreview | null | undefined} early
   */
  start(pageId, early) {
    if (!this.dispatch({ type: "start", pageId })) return;
    if (!early) {
      this.dispatch({ type: "refused" });
      return;
    }
    this.#releases.push(early.onInvalidate(() => this.dispatch({ type: "invalidated" })));
    early.answer.then(
      (answer) =>
        this.dispatch(
          answer?.ok && typeof answer.principal === "string" && isPagePreview(answer.preview)
            ? { type: "resolved", pageId, principal: answer.principal, preview: answer.preview }
            : { type: "refused" },
        ),
      () => this.dispatch({ type: "refused" }),
    );
  }

  /** Run one event. Returns whether the machine accepted it.
   * @param {BootPreviewEvent} event
   * @returns {boolean}
   */
  dispatch(event) {
    const result = bootPreviewMachine.step(this.store.snapshot(), event);
    if (result.rejected) return false;
    this.store.update(() => result.state);
    for (const effect of result.effects) {
      if (effect.type !== "release") throw new Error(`unknown effect ${effect.type}`);
      for (const release of this.#releases.splice(0)) release();
    }
    return true;
  }
}
