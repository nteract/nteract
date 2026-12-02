// @ts-check
/**
 * A creation-only focus request must not follow navigation into another Page.
 * @param {HTMLInputElement | null | undefined} input
 * @param {{ canWrite?: boolean } | null | undefined} createdSession
 * @param {{ canWrite?: boolean } | null | undefined} activeSession
 * @returns {boolean}
 */
export function focusCreatedPageTitle(input, createdSession, activeSession) {
  if (
    !createdSession ||
    createdSession !== activeSession ||
    !activeSession.canWrite ||
    !input?.isConnected ||
    input.readOnly
  )
    return false;
  input.focus({ preventScroll: true });
  input.select();
  return true;
}

/**
 * @param {{
 *   key: string;
 *   isComposing?: boolean;
 *   nativeEvent?: { isComposing?: boolean };
 *   keyCode?: number;
 *   altKey: boolean;
 *   ctrlKey: boolean;
 *   metaKey: boolean;
 *   shiftKey: boolean;
 * }} event
 * @param {boolean} canWrite
 * @returns {boolean}
 */
export function titleHandsOffToBody(event, canWrite) {
  return Boolean(
    canWrite &&
    event.key === "Enter" &&
    !event.isComposing &&
    !event.nativeEvent?.isComposing &&
    event.keyCode !== 229 &&
    !event.altKey &&
    !event.ctrlKey &&
    !event.metaKey &&
    !event.shiftKey,
  );
}
