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

export async function recentComments(tool, args, principal, signal, priorCrawledIds = []) {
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
  const updates = [];
  const pages = snapshot.pages.map((page) => {
    const id = page.page_id;
    if (page.error) return page;
    const delta = changes.find((change) => change.page_id === id);
    if (delta?.error === "inaccessible") return delta;
    const fresh = new Set(delta?.messages?.map(messageKey));
    const watchUnavailable = delta?.error === "unavailable";
    // A failed comparison keeps its baseline so the next visit can retry, and
    // stays in the active segment so capping at 2,000 does not evict it.
    // Only advance an unmodified baseline: another tab may have checked since.
    if (!watchUnavailable && seen.get(id) === prior.get(id)) {
      updates.push([id, page.comment_revision]);
    } else if (seen.has(id)) {
      updates.push([id, seen.get(id)]);
    } else if (watchUnavailable && prior.has(id)) {
      updates.push([id, prior.get(id)]);
    }
    return {
      ...page,
      ...(watchUnavailable && { watchUnavailable: true }),
      messages: page.messages.map((message) => ({
        ...message,
        fresh: fresh.has(messageKey(message)),
      })),
    };
  });
  // Store most-recently-active Pages first so capping at 2,000 evicts the
  // oldest tail instead of the top of the library. Cursor batches insert their
  // updates right after already-crawled active IDs and before stale entries.
  let nextSeen = seen;
  if (updates.length) {
    const active = new Map();
    const updateMap = new Map(updates);
    if (args?.cursor) {
      for (const id of priorCrawledIds) {
        if (updateMap.has(id)) {
          active.set(id, updateMap.get(id));
          updateMap.delete(id);
        } else if (seen.has(id)) {
          active.set(id, seen.get(id));
        }
      }
    }
    for (const [id, rev] of updateMap) active.set(id, rev);
    for (const [id, rev] of seen) if (!active.has(id)) active.set(id, rev);
    nextSeen = active;
  }
  try {
    localStorage.setItem(key(principal), JSON.stringify([...nextSeen].slice(0, 2000)));
  } catch {}
  return { ...snapshot, pages };
}
