// Interprets comment-composer-machine.ts for the viewer.
//
// The store holds the machine state, the captured passage (`composer`) and the
// draft body. The body is local UI state: `{ text, spans }` from the rich
// comment editor (CommentRichText), where `spans` are the editor's spans and
// `text` their readable text for copy and recovery, or "" when empty. It
// reaches the shared document only through `send`.
import { commentComposerMachine } from "./comment-composer-machine.ts";
import { Store } from "./store.ts";
import { commentSpansMeasure } from "../model/comment-text.mjs";

export type CommentSpan = import("../model/comment-text.mjs").CommentSpan;
export type RichCommentDraft = { text?: string; spans?: readonly CommentSpan[] };
export type CommentDraftBody = string | RichCommentDraft | null | undefined;
export type ComposerCapture = Readonly<{
  key: string;
  draft: import("./comment-draft.ts").CommentDraft;
  quote: string;
}>;
export type CommentComposerSnapshot = {
  state: import("./comment-composer-machine.ts").CommentComposerState;
  composer: ComposerCapture | null;
  body: CommentDraftBody;
};
export type CommentComposerAdapters = {
  send: (
    composer: ComposerCapture | null,
    body: CommentDraftBody,
  ) => string | null | undefined | Promise<string | null | undefined>;
  focusComposer?: () => void;
  returnFocus?: (composer: ComposerCapture | null) => void;
  flash?: (threadId: string) => void;
};

/**
 * Whether a draft body has content worth keeping and sending: by the
 * comment content rule, text that isn't whitespace or an image.
 */
export const hasDraftText = (value: CommentDraftBody): boolean =>
  typeof value === "object" && value !== null && Array.isArray(value.spans)
    ? commentSpansMeasure(value.spans).content
    : Boolean((typeof value === "string" ? value : "").trim());

/**
 * A draft body's readable text, for copy, display and recovery.
 */
export const draftText = (value: CommentDraftBody): string =>
  typeof value === "string"
    ? value
    : typeof value === "object" && value !== null && typeof value.text === "string"
      ? value.text
      : "";

/**
 * The comment write for a draft body, as `[input, spans]` for
 * `session.comment`: a rich draft's spans as the editor wrote them, or a bare
 * string as literal text.
 */
export const draftComment = (
  value: CommentDraftBody,
): [Record<string, unknown>, readonly CommentSpan[] | undefined] =>
  typeof value === "object" && value !== null && Array.isArray(value.spans)
    ? [{}, value.spans]
    : [{ body: draftText(value), body_format: "plain" }, undefined];

const EMPTY: Readonly<CommentComposerSnapshot> = Object.freeze({
  state: commentComposerMachine.initial,
  composer: null,
  body: "",
});

export class CommentComposer {
  store: Store<CommentComposerSnapshot> = new Store(EMPTY);

  #adapters: CommentComposerAdapters;

  #newKey: () => string;
  /**
   * Adapters run the machine's effects:
   * - send(composer, body): write the draft. Returns the new thread id (or a
   *   promise of it). A throw or rejection reports `failed`.
   * - focusComposer(), returnFocus(composer), flash(threadId).
   */
  constructor(
    adapters: CommentComposerAdapters,
    { newKey = () => crypto.randomUUID() }: { newKey?: () => string } = {},
  ) {
    this.#adapters = adapters;
    this.#newKey = newKey;
  }

  snapshot(): CommentComposerSnapshot {
    return this.store.snapshot();
  }
  /**
   * Comment was chosen on `draft` (from captureCommentDraft).
   */
  start(draft: import("./comment-draft.ts").CommentDraft, quote: string = ""): boolean {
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
  /**
   * Reopen the dismissed draft where it was.
   */
  reopen(): boolean {
    const key = this.snapshot().composer?.key;
    return key ? this.#dispatch({ type: "start", key }) : false;
  }

  change(body: CommentDraftBody) {
    if (!this.snapshot().composer) return;
    this.store.update((current) => ({ ...current, body }));
  }

  dismiss({ returnFocus = false }: { returnFocus?: boolean } = {}): boolean {
    return this.#dispatch({
      type: "dismiss",
      empty: !hasDraftText(this.snapshot().body),
      returnFocus,
    });
  }

  cancel(): boolean {
    return this.#dispatch({ type: "cancel" });
  }

  submit(): boolean {
    if (!hasDraftText(this.snapshot().body)) return false;
    return this.#dispatch({ type: "submit" });
  }

  reset(): boolean {
    return this.#dispatch({ type: "reset" });
  }
  /** Move focus into the visible composer, for a surface that just stopped
   * accepting focus. Does nothing while the composer is closed. */
  focus() {
    const { name } = this.snapshot().state;
    if (name === "open" || name === "sending") this.#adapters.focusComposer?.();
  }
  /**
   * Step the machine; on acceptance apply `update` and the state, then run
   *  the effects. Returns whether the event was accepted.
   */
  #dispatch(
    event: import("./comment-composer-machine.ts").CommentComposerEvent,
    update: (current: CommentComposerSnapshot) => CommentComposerSnapshot = (current) => current,
  ): boolean {
    const before = this.snapshot();
    const result = commentComposerMachine.step(before.state, event);
    if (result.rejected) return false;
    const next = this.store.update((current) => ({ ...update(current), state: result.state }));
    for (const effect of result.effects) this.#run(effect, next, before);
    return true;
  }

  #run(
    effect: import("./comment-composer-machine.ts").CommentComposerEffect,
    current: CommentComposerSnapshot,
    before: CommentComposerSnapshot,
  ) {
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
    const unknownEffect = effect as { type?: unknown };
    throw new Error(`unknown effect ${unknownEffect.type}`);
  }

  #send(key: string, { composer, body }: CommentComposerSnapshot) {
    const failed = (error: unknown) => {
      const errorMessage =
        error !== null && typeof error === "object" && "message" in error
          ? (error as { message?: unknown }).message
          : undefined;
      return this.#dispatch({
        type: "failed",
        key,
        message: String(errorMessage || error || "Couldn't send the comment"),
      });
    };

    let pending: string | null | undefined | Promise<string | null | undefined>;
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

/**
 * What a recovery record keeps of a draft body: its text and, for a rich
 * draft, its spans as plain data (IndexedDB keeps no class instances), so the
 * archive can export its formatting and images.
 */
export const draftRecord = (value: CommentDraftBody): { body: string; spans?: CommentSpan[] } => ({
  body: draftText(value),
  ...(typeof value === "object" &&
    value !== null &&
    Array.isArray(value.spans) && {
      spans: JSON.parse(JSON.stringify(value.spans)) as CommentSpan[],
    }),
});
