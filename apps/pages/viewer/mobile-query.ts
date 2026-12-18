// The phone layout's media query, on its own so the home route can ask
// "is this a phone?" without loading the viewport tracker beside it
// (visual-viewport.ts, which loads with the editor).

/** Narrow touch screens get the compact bar; desktop keeps its toolbar. */
export const MOBILE_EDITOR_QUERY = "(max-width: 600px) and (pointer: coarse)";
