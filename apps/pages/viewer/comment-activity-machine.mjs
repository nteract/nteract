export const MAX_AUTO_BATCHES = 8;

export const initial = () => ({
  name: "loading",
  pages: [],
  cursor: null,
  remaining: MAX_AUTO_BATCHES,
});
const load = (state) => ({ type: "load", cursor: state.cursor });
export const openingEffects = (state) => [load(state)];

export function transition(state, event) {
  const stay = { state, effects: [] };
  if (event.type === "close") return { state, effects: [{ type: "close" }] };
  if (state.name === "loading") {
    if (event.type === "failed") return { state: { ...state, name: "failed" }, effects: [] };
    if (event.type !== "loaded") return stay;
    const pages = new Map(state.pages.map((page) => [page.page_id, page]));
    for (const page of event.answer.pages) pages.set(page.page_id, page);
    const cursor = event.answer.next_cursor ?? null;
    const remaining = Math.max(0, state.remaining - 1);
    const auto = Boolean(cursor && remaining > 0);
    const next = {
      name: auto ? "loading" : "ready",
      pages: [...pages.values()],
      cursor,
      remaining,
    };
    return { state: next, effects: auto ? [load(next)] : [] };
  }
  if (event.type === "more" && state.name === "ready" && state.cursor) {
    const next = { ...state, name: "loading", remaining: MAX_AUTO_BATCHES };
    return { state: next, effects: [load(next)] };
  }
  if (event.type === "refresh") {
    const next = initial();
    return { state: next, effects: [load(next)] };
  }
  if (event.type === "retry" && state.name === "failed")
    return { state: { ...state, name: "loading" }, effects: [load(state)] };
  return stay;
}
