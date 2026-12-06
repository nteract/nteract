/** Link copy approved by the Page owner for publication. */
export function publishedLinkDescription(preview: {
  author?: string;
  description: string;
}): string {
  const author = preview.author?.trim();
  return [author && `by ${author}`, preview.description.trim()].filter(Boolean).join(" · ");
}
