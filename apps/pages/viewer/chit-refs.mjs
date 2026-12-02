// @ts-check
// The tab's PageRefs, for chits (page-chits.mjs). The shell creates the
// store (main.jsx) before the editor chunk loads; this module has no editor
// dependencies, so giving it here doesn't pull Wordgard into the shell.
/** @type {import("./page-refs.mjs").PageRefs | null} */
let refs = null;

/** Give chits the tab's PageRefs.
 * @param {import("./page-refs.mjs").PageRefs | null} pageRefs
 */
export function provideChitRefs(pageRefs) {
  refs = pageRefs;
}

/** The tab's PageRefs, or null before the shell gave them.
 * @returns {import("./page-refs.mjs").PageRefs | null}
 */
export const chitRefs = () => refs;
