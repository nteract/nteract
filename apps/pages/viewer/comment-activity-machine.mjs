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
    return {
      state: { name: "ready", pages: [...pages.values()], cursor: event.answer.next_cursor },
      effects: [],
    };
  }
  if (event.type === "refresh") {
    const next = initial();
    return { state: next, effects: [load(next)] };
  }
  if (
    (event.type === "more" && state.name === "ready" && state.cursor) ||
    (event.type === "retry" && state.name === "failed")
  )
    return { state: { ...state, name: "loading" }, effects: [load(state)] };
  return stay;
}
