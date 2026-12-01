// @ts-check
/**
 * Which comment targets bring their passage into view, for the block
 * editors (WordgardEditor). A `quote` target (Open in Page, a quote in the
 * Comments panel) reveals its passage whenever an editor that holds it asks.
 * A target with `reveal` (a linked thread, ?thread=) reveals it once: the
 * first editor that shows it records the target's `request`, and no editor
 * scrolls for that request again, through later syncs, new messages or an
 * editor's remount. Any other target reveals nothing.
 *
 * @typedef {{ id: string, request: number, source?: string, reveal?: boolean }} RevealTarget
 * @typedef {{ id: string }} RevealThread
 */

/** A reveal rule with its own memory of the request it showed. */
export function passageReveal() {
  /** @type {number | null} */
  let shown = null;
  /**
   * Reveal `target`'s thread among `threads` with `show`, which answers
   * whether the passage was there to show.
   *
   * @param {RevealTarget | null | undefined} target
   * @param {readonly RevealThread[] | null | undefined} threads
   * @param {(thread: RevealThread) => boolean | undefined} show
   */
  return (target, threads, show) => {
    if (!target || (target.source !== "quote" && !target.reveal)) return;
    if (target.reveal && shown === target.request) return;
    const thread = threads?.find((item) => item.id === target.id);
    if (thread && show(thread) && target.reveal) shown = target.request;
  };
}
