// What the browser and the Page host share about keyed tables, apart from
// keyed-tables.ts so the viewer doesn't load the host's edit code.

/** The edit_page operations that name table rows by key. */
export const ROW_OPS: ReadonlySet<unknown> = new Set(["upsert_rows", "patch_rows", "delete_rows"]);

/** `text` as a key compares it: NFC, whitespace joined, case kept. */
export const normalizeKey = (text: string): string =>
  text.normalize("NFC").replace(/\s+/g, " ").trim();
