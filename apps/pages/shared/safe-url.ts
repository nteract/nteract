// The library preview needs URL policy before the editor and its mark registry load.
export function safeUrl(value: unknown): value is string {
  return (
    typeof value === "string" &&
    ![...value].some((c) => c.charCodeAt(0) <= 32 || c.charCodeAt(0) === 127) &&
    !/^[a-z][a-z0-9+.-]*:/i.test(value.replace(/^(https?|mailto|tel):/i, ""))
  );
}
