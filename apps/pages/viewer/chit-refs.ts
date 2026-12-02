// The tab's PageRefs, for chits (page-chits.ts). The shell creates the
// store (main.tsx) before the editor chunk loads; this module has no editor
// dependencies, so giving it here doesn't pull Wordgard into the shell.

let refs: import("./page-refs.ts").PageRefs | null = null;

/**
 * Give chits the tab's PageRefs.
 */
export function provideChitRefs(pageRefs: import("./page-refs.ts").PageRefs | null) {
  refs = pageRefs;
}

/**
 * The tab's PageRefs, or null before the shell gave them.
 */
export const chitRefs = (): import("./page-refs.ts").PageRefs | null => refs;
