export function parseJsonEvent<T = unknown>(json: string | T): T {
  return typeof json === "string" ? (JSON.parse(json) as T) : json;
}
