export type AccountLink = { label: string; href: string };

// Check both deployment configuration and session responses. A bad override
// should leave the rest of the account menu (and sign-in) working.
export function accountLinks(value: unknown): AccountLink[] {
  if (!Array.isArray(value)) return [];
  const links: AccountLink[] = [];
  for (const item of value) {
    if (!item || typeof item.label !== "string" || typeof item.href !== "string") continue;
    const label = item.label.trim();
    if (!label || label.length > 40 || /[\p{Cc}\p{Bidi_Control}]/u.test(label)) continue;
    let url: URL;
    try {
      url = new URL(item.href);
    } catch {
      continue;
    }
    if (url.protocol !== "https:" || url.username || url.password) continue;
    if (links.some((link) => link.href === url.href)) continue;
    links.push({ label, href: url.href });
    if (links.length === 2) break;
  }
  return links;
}
