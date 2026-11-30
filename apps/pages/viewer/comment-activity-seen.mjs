// A browser remembers only the comments revision it last displayed per Page.
// A newly discovered Page has no baseline, so its messages carry no "New" claim.
const key = (principal) => "pages.recent-comments.revisions." + principal;
function read(principal) {
  try {
    return new Map(JSON.parse(localStorage.getItem(key(principal))) ?? []);
  } catch {
    return new Map();
  }
}

const messageKey = (message) => JSON.stringify([message.thread_id, message.message_id]);

export async function recentComments(tool, args, principal, signal) {
  const call = (options) => tool("list_comment_activity", options, { signal });
  const prior = principal && read(principal);
  const snapshot = await call(args);
  signal.throwIfAborted();
  if (!principal) return snapshot;
  const watch = snapshot.pages
    .filter(
      (page) =>
        !page.error && prior.has(page.page_id) && page.comment_revision !== prior.get(page.page_id),
    )
    .map(({ page_id }) => ({ page_id, comment_revision: prior.get(page_id) }));
  const changes = watch.length ? (await call({ watch })).pages : [];
  signal.throwIfAborted();
  const seen = read(principal);
  const pages = snapshot.pages.map((page) => {
    const id = page.page_id;
    if (page.error) return page;
    const delta = changes.find((change) => change.page_id === id);
    if (delta?.error === "inaccessible") return delta;
    const fresh = new Set(delta?.messages?.map(messageKey));
    // A failed comparison keeps its baseline so the next visit can retry.
    // Only advance an unmodified baseline: another tab may have checked since.
    if (delta?.error !== "unavailable" && seen.get(id) === prior.get(id)) {
      seen.delete(id);
      seen.set(id, page.comment_revision);
    }
    return {
      ...page,
      messages: page.messages.map((message) => ({
        ...message,
        fresh: fresh.has(messageKey(message)),
      })),
    };
  });
  try {
    localStorage.setItem(key(principal), JSON.stringify([...seen].slice(-2000)));
  } catch {}
  return { ...snapshot, pages };
}
