/** Text from a caught exception, including non-Error values thrown by callers. */
export function exceptionMessage(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

/** The editor also accepts serialized errors from its host. */
export function editorErrorMessage(cause: unknown): string {
  if (cause && typeof cause === "object" && "message" in cause) {
    const message = cause.message;
    return message === undefined ? "" : String(message);
  }
  return cause == null ? "" : String(cause);
}
