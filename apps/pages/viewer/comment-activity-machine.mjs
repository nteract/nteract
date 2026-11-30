export const initial = () => ({ name: "loading", pages: [], cursor: null });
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
    const cursor = event.answer.next_cursor;
    const next = { name: cursor ? "loading" : "ready", pages: [...pages.values()], cursor };
    return { state: next, effects: cursor ? [load(next)] : [] };
  }
  if (event.type === "refresh") {
    const next = initial();
    return { state: next, effects: [load(next)] };
  }
  if (event.type === "retry" && state.name === "failed")
    return { state: { ...state, name: "loading" }, effects: [load(state)] };
  return stay;
}
