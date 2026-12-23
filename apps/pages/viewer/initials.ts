/**
 * Up to two initials from a name, for a person without an avatar.
 */
export function initials(name: string | null | undefined): string {
  const words = String(name ?? "")
    .trim()
    .split(/\s+/u)
    .filter(Boolean);
  const last = words.at(-1);
  const letters = words.length > 1 && last ? [words[0], last] : words.slice(0, 1);
  return letters.map((word) => [...word][0].toUpperCase()).join("");
}
