/** One line of a live table's History: what an edit did, and to which rows. */
import type { TableHistoryEntry } from "./table-client.ts";

export const count = (n: number, one: string) =>
  `${n.toLocaleString()} ${one}${n === 1 ? "" : "s"}`;

type Change = NonNullable<TableHistoryEntry["rows"]>[number]["change"];

export function changeSummary({ seq, counts, undoes, rows = [] }: TableHistoryEntry): string {
  const listed = (names: string[]) =>
    names.length < 2 ? names.join() : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
  /** The rows by name, or their number unless every one of them has a name. */
  const named = (change: Change) => {
    const names = rows.flatMap((row) =>
      row.change === change && row.name ? [`“${row.name}”`] : [],
    );
    return names.length === counts[change] ? listed(names) : count(counts[change], "row");
  };
  if (undoes !== null) {
    const names = rows.flatMap(({ name }) => (name ? [`“${name}”`] : []));
    const touched = counts.inserted + counts.updated + counts.deleted;
    return touched && names.length === touched
      ? `Undid change to ${listed(names)}`
      : `Undid change ${undoes}`;
  }
  if (seq === 1) return `Made the table with ${count(counts.inserted, "row")}`;
  const parts = [
    counts.inserted && `added ${named("inserted")}`,
    counts.updated && `changed ${named("updated")}`,
    counts.deleted && `deleted ${named("deleted")}`,
  ].filter(Boolean);
  const text = parts.length ? parts.join(", ") : "changed columns or the title";
  return text[0].toUpperCase() + text.slice(1);
}
