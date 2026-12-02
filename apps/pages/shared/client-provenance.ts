/**
 * Request assertions only. These fields establish neither authority nor
 * durable attribution. No server-generated agent/session identity belongs here.
 */
export function normalizeAgentAssertions(
  value: unknown,
): Readonly<{ name?: string; id?: string; model?: string }> | undefined {
  if (value === undefined) return undefined;

  function invalid(field?: string): never {
    throw Object.assign(new Error(`Invalid _meta.agent${field ? `.${field}` : ""}`), {
      status: 400,
      code: "invalid_arguments",
    });
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) invalid();
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record);
  if (keys.length > 3 || keys.some((key) => !["name", "id", "model"].includes(key))) invalid();

  const result: { name?: string; id?: string; model?: string } = {};

  const fields: Array<["name" | "id" | "model", number]> = [
    ["name", 80],
    ["id", 128],
    ["model", 120],
  ];
  for (const [field, limit] of fields) {
    if (!Object.hasOwn(record, field)) continue;
    const text = record[field];
    if (
      typeof text !== "string" ||
      text.length > limit ||
      !text.trim() ||
      new TextEncoder().encode(text).byteLength > limit ||
      // Control and bidi formatting characters cannot masquerade as labels.
      // eslint-disable-next-line no-control-regex
      /[\x00-\x1f\x7f-\x9f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/u.test(text)
    )
      invalid(field);
    result[field] = text.trim();
  }
  return Object.keys(result).length ? Object.freeze(result) : undefined;
}
