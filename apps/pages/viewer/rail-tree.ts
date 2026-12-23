// The rows of the rail's Project tree (PageRail.tsx): the Project's Pages
// and sub-pages in the Project's own order (projects.ts projectTree), with
// each parent folded or open. Pure.
import { projectTree } from "./projects.ts";

export type RailTreePage = {
  page_id: string;
  title?: string | null;
  parent_id?: string | null;
  position?: string | null;
  [key: string]: unknown;
};
export type RailTreeRow<T extends RailTreePage = RailTreePage> = {
  page: T;
  depth: number;
  /** The Page holds Pages. */
  parent: boolean;
  /** Its Pages show. */
  open: boolean;
};

/**
 * The rows that show, and how many Pages the Project holds.
 *
 * A parent is folded until it is opened, except the open Page's ancestors,
 * which start open so the marked row shows. `folds` holds each parent the
 * person opened (`true`) or folded (`false`).
 *
 * With `query`, every Page whose title holds it shows, at one depth.
 */
export function railTreeRows<T extends RailTreePage>(
  pages: readonly T[],
  {
    folds = new Map(),
    currentId = null,
    query = "",
  }: {
    folds?: ReadonlyMap<string, boolean>;
    currentId?: string | null;
    query?: string;
  } = {},
): { rows: RailTreeRow<T>[]; total: number } {
  const tree = projectTree(pages as readonly (T & { page_id: string })[]);
  const total = tree.length;
  const text = query.trim().toLowerCase();
  if (text)
    return {
      total,
      rows: tree
        .filter(({ page }) => (page.title || "Untitled").toLowerCase().includes(text))
        .map(({ page }) => ({ page, depth: 0, parent: false, open: false })),
    };
  // The path to each row, from the rows before it: projectTree lists a Page's
  // descendants straight after it.
  const path: string[] = [];
  let ancestors: ReadonlySet<string> = new Set();
  for (const { page, depth } of tree) {
    path.length = depth;
    if (page.page_id === currentId) ancestors = new Set(path);
    path.push(page.page_id);
  }
  const rows: RailTreeRow<T>[] = [];
  // Rows deeper than this are inside a folded parent.
  let hiddenBelow = Infinity;
  tree.forEach(({ page, depth }, at) => {
    if (depth > hiddenBelow) return;
    const parent = (tree[at + 1]?.depth ?? 0) > depth;
    const open = parent && (folds.get(page.page_id) ?? ancestors.has(page.page_id));
    hiddenBelow = parent && !open ? depth : Infinity;
    rows.push({ page, depth, parent, open });
  });
  return { rows, total };
}
