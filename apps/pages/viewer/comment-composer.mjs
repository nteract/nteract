// @ts-check
// Interprets comment-composer-machine.mjs for the viewer.
//
// The store holds the machine state, the captured passage (`composer`) and the
// draft body. The body is local UI state: `{ text, spans }` from the rich
// comment editor (CommentRichText), where `spans` are the editor's spans and
// `text` their readable text for copy and recovery, or "" when empty. It
// reaches the shared document only through `send`.
import { commentComposerMachine } from "./comment-composer-machine.mjs";
import { Store } from "./store.mjs";
import { commentSpansMeasure } from "../model/comment-text.mjs";

/**
 * @typedef {import("../model/comment-text.mjs").CommentSpan} CommentSpan
 * @typedef {{ text?: string; spans?: readonly CommentSpan[] }} RichCommentDraft
 * @typedef {string | RichCommentDraft | null | undefined} CommentDraftBody
 * @typedef {Readonly<{ key: string; draft: unknown; quote: string }>} ComposerCapture
 * @typedef {{
 *   state: import("./comment-composer-machine.mjs").CommentComposerState;
 *   composer: ComposerCapture | null;
 *   body: CommentDraftBody;
 * }} CommentComposerSnapshot
 * @typedef {{
 *   send: (composer: ComposerCapture | null, body: CommentDraftBody) => string | null | undefined | Promise<string | null | undefined>;
 *   focusComposer?: () => void;
 *   returnFocus?: (composer: ComposerCapture | null) => void;
 *   flash?: (threadId: string) => void;
 * }} CommentComposerAdapters
 */

/** Whether a draft body has content worth keeping and sending: by the
 * comment content rule, text that isn't whitespace or an image.
 * @param {CommentDraftBody} value
 * @returns {boolean} */
export const hasDraftText = (value) =>
  typeof value === "object" && value !== null && Array.isArray(value.spans)
    ? commentSpansMeasure(value.spans).content
    : Boolean((typeof value === "string" ? value : "").trim());

/** A draft body's readable text, for copy, display and recovery.
 * @param {CommentDraftBody} value
 * @returns {string} */
export const draftText = (value) =>
  typeof value === "string"
    ? value
    : typeof value === "object" && value !== null && typeof value.text === "string"
      ? value.text
      : "";

/** The comment write for a draft body, as `[input, spans]` for
 * `session.comment`: a rich draft's spans as the editor wrote them, or a bare
 * string as literal text.
 * @param {CommentDraftBody} value
 * @returns {[Record<string, unknown>, readonly CommentSpan[] | undefined]} */
export const draftComment = (value) =>
  typeof value === "object" && value !== null && Array.isArray(value.spans)
    ? [{}, value.spans]
    : [{ body: draftText(value), body_format: "plain" }, undefined];

/** @type {Readonly<CommentComposerSnapshot>} */
const EMPTY = Object.freeze({ state: commentComposerMachine.initial, composer: null, body: "" });

export class CommentComposer {
  /** @type {Store<CommentComposerSnapshot>} */
  store = new Store(EMPTY);
  /** @type {CommentComposerAdapters} */
  #adapters;
  /** @type {() => string} */
  #newKey;
  /**
   * Adapters run the machine's effects:
   * - send(composer, body): write the draft. Returns the new thread id (or a
   *   promise of it). A throw or rejection reports `failed`.
   * - focusComposer(), returnFocus(composer), flash(threadId).
   * @param {CommentComposerAdapters} adapters
   * @param {{ newKey?: () => string }} [options]
   */
  constructor(adapters, { newKey = () => crypto.randomUUID() } = {}) {
    this.#adapters = adapters;
    this.#newKey = newKey;
  }
  /** @returns {CommentComposerSnapshot} */
  snapshot() {
    return this.store.snapshot();
  }
  /** Comment was chosen on `draft` (from captureCommentDraft).
   * @param {unknown} draft
   * @param {string} [quote]
   * @returns {boolean} */
  start(draft, quote = "") {
    const current = this.snapshot();
    if (current.state.name === "sending") return false;
    if (current.composer) {
      if (hasDraftText(current.body)) {
        const { key } = current.composer;
        return this.#dispatch({ type: "start", key }, (snapshot) => ({
          ...snapshot,
          composer: Object.freeze({ key, draft, quote }),
        }));
      }
      this.dismiss();
    }
    const key = this.#newKey();
    return this.#dispatch({ type: "start", key }, (current) => ({
      ...current,
      composer: Object.freeze({ key, draft, quote }),
    }));
  }
  /** Reopen the dismissed draft where it was.
   * @returns {boolean} */
  reopen() {
    const key = this.snapshot().composer?.key;
    return key ? this.#dispatch({ type: "start", key }) : false;
  }
  /** @param {CommentDraftBody} body */
  change(body) {
    if (!this.snapshot().composer) return;
    this.store.update((current) => ({ ...current, body }));
  }
  /**
   * @param {{ returnFocus?: boolean }} [options]
   * @returns {boolean}
   */
  dismiss({ returnFocus = false } = {}) {
    return this.#dispatch({
      type: "dismiss",
      empty: !hasDraftText(this.snapshot().body),
      returnFocus,
    });
  }
  /** @returns {boolean} */
  cancel() {
    return this.#dispatch({ type: "cancel" });
  }
  /** @returns {boolean} */
  submit() {
    if (!hasDraftText(this.snapshot().body)) return false;
    return this.#dispatch({ type: "submit" });
  }
  /** @returns {boolean} */
  reset() {
    return this.#dispatch({ type: "reset" });
  }
  /** Move focus into the visible composer, for a surface that just stopped
   * accepting focus. Does nothing while the composer is closed. */
  focus() {
    const { name } = this.snapshot().state;
    if (name === "open" || name === "sending") this.#adapters.focusComposer?.();
  }
  /** Step the machine; on acceptance apply `update` and the state, then run
   * the effects. Returns whether the event was accepted.
   * @param {import("./comment-composer-machine.mjs").CommentComposerEvent} event
   * @param {(current: CommentComposerSnapshot) => CommentComposerSnapshot} [update]
   * @returns {boolean} */
  #dispatch(event, update = (current) => current) {
    const before = this.snapshot();
    const result = commentComposerMachine.step(before.state, event);
    if (result.rejected) return false;
    const next = this.store.update((current) => ({ ...update(current), state: result.state }));
    for (const effect of result.effects) this.#run(effect, next, before);
    return true;
  }
  /**
   * @param {import("./comment-composer-machine.mjs").CommentComposerEffect} effect
   * @param {CommentComposerSnapshot} current
   * @param {CommentComposerSnapshot} before
   */
  #run(effect, current, before) {
    const adapters = this.#adapters;
    switch (effect.type) {
      case "discardDraft":
        this.store.update((value) => ({ ...value, composer: null, body: "" }));
        return;
      case "focusComposer":
        return adapters.focusComposer?.();
      case "returnFocus":
        return adapters.returnFocus?.(current.composer ?? before.composer);
      case "flash":
        return adapters.flash?.(effect.threadId);
      case "send":
        return this.#send(effect.key, current);
    }
    const unknownEffect = /** @type {{ type?: unknown }} */ (effect);
    throw new Error(`unknown effect ${unknownEffect.type}`);
  }
  /**
   * @param {string} key
   * @param {CommentComposerSnapshot} current
   */
  #send(key, { composer, body }) {
    /** @param {unknown} error */
    const failed = (error) => {
      const errorMessage =
        error !== null && typeof error === "object" && "message" in error
          ? /** @type {{ message?: unknown }} */ (error).message
          : undefined;
      return this.#dispatch({
        type: "failed",
        key,
        message: String(errorMessage || error || "Couldn't send the comment"),
      });
    };
    /** @type {string | null | undefined | Promise<string | null | undefined>} */
    let pending;
    try {
      pending = this.#adapters.send(composer, body);
    } catch (error) {
      // Report after this dispatch finishes so the store sees `sending` first.
      queueMicrotask(() => failed(error));
      return;
    }
    Promise.resolve(pending).then(
      (threadId) => this.#dispatch({ type: "sent", key, threadId: threadId || null }),
      failed,
    );
  }
}

/** What a recovery record keeps of a draft body: its text and, for a rich
 * draft, its spans as plain data (IndexedDB keeps no class instances), so the
 * archive can export its formatting and images.
 * @param {CommentDraftBody} value
 * @returns {{ body: string; spans?: CommentSpan[] }} */
export const draftRecord = (value) => ({
  body: draftText(value),
  ...(typeof value === "object" &&
    value !== null &&
    Array.isArray(value.spans) && {
      spans: /** @type {CommentSpan[]} */ (JSON.parse(JSON.stringify(value.spans))),
    }),
});
