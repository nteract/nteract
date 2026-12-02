/**
 * A creation-only focus request must not follow navigation into another Page.
 */
export function focusCreatedPageTitle(
  input: HTMLInputElement | null | undefined,
  createdSession: { canWrite?: boolean } | null | undefined,
  activeSession: { canWrite?: boolean } | null | undefined,
): boolean {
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

export function titleHandsOffToBody(
  event: {
    key: string;
    isComposing?: boolean;
    nativeEvent?: { isComposing?: boolean };
    keyCode?: number;
    altKey: boolean;
    ctrlKey: boolean;
    metaKey: boolean;
    shiftKey: boolean;
  },
  canWrite: boolean,
): boolean {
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
