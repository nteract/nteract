/** The live tables on listed Pages. Apart from projects.ts, so the library's list
 * can name them without splitting that module off the home screen's chunks. */

export type ProjectTable = { table_id: string; title: string };
/** A live table, and those of the listed Pages it is on. */
export type ProjectTableRow<T> = { table: ProjectTable; pages: T[] };
export const tableTitle = (table: ProjectTable): string => table.title || "Untitled table";
/** Where a table is: its Page's title, or how many Pages it is on. */
export const tablePlace = (pages: readonly { title?: unknown }[]): string =>
  pages.length === 1 ? String(pages[0].title || "Untitled") : `${pages.length} Pages`;

/** The live tables on `pages`, each once, in the order the Pages first show
 * them. */
export function tablesOn<T extends object>(pages: Iterable<T>): ProjectTableRow<T>[] {
  const rows = new Map<string, ProjectTableRow<T>>();
  for (const page of pages)
    for (const table of (page as { tables?: readonly ProjectTable[] }).tables ?? []) {
      const row = rows.get(table.table_id);
      if (row) row.pages.push(page);
      else rows.set(table.table_id, { table, pages: [page] });
    }
  return [...rows.values()];
}

/** The live tables in a Project, given its Pages in tree order (projectTree).
 * With `query`, those whose title holds it. */
export function projectTables<T extends object>(
  pages: Iterable<T>,
  query = "",
): ProjectTableRow<T>[] {
  const text = query.trim().toLowerCase();
  return tablesOn(pages).filter(({ table }) => tableTitle(table).toLowerCase().includes(text));
}
