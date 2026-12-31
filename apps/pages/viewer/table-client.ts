/** Requests a tab sends to a live table's object (worker/table-tools.ts). */
import { request } from "./request.ts";
import type { Cell } from "./table-cell-machine.ts";
import type { TableEdit, TableSaveOutcome } from "./table-edits.ts";
import type { TableRequest } from "./table-history.ts";

export type TableEditor = { principal: string; name: string | null; agent: string | null };
export type TableHistoryEntry = {
  seq: number;
  at: number;
  actor: TableEditor;
  counts: { inserted: number; updated: number; unchanged: number; deleted: number };
  undoes: number | null;
  /** The rows it touched, when they are few. A row since deleted is missing for
   * someone who can't edit. */
  rows?: { row_id: string; name: string | null; change: "inserted" | "updated" | "deleted" }[];
};
export type TablePlace = {
  page_id: string;
  placed_at: number;
  /** Null for a Page this person can't open. Only the table's owner is told of one. */
  title: string | null;
  project_id: string | null;
  /** The Page the table belongs to: a Project's own content, or a Page. */
  home?: boolean;
};
export type TablePlaces = { owner: boolean; places: TablePlace[]; hidden: number };

const post = (path: string, body: unknown, keepalive = false) => {
  const text = JSON.stringify(body);
  return request(`/api/tables${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: text,
    // Browsers cap the bodies that outlive a tab at 64 KiB.
    ...(keepalive && text.length < 16_384 && { keepalive: true }),
  });
};

/** Make a table on a Page. The same nonce makes the same table. */
export const createTable = (pageId: string, nonce: string, edit: TableRequest) =>
  post("", { page_id: pageId, nonce, ...edit }) as Promise<{ table_id: string; seq: number }>;

export async function saveTable(
  { table_id: tableId, ...edit }: TableEdit,
  pageId: string | null,
): Promise<TableSaveOutcome> {
  try {
    const answer = (await post(
      `/${tableId}`,
      { ...edit, ...(pageId && { page_id: pageId }) },
      true,
    )) as { seq?: unknown } | null;
    return { status: "ok", seq: Number(answer?.seq ?? 0) };
  } catch (error) {
    const refusal = error as {
      status?: number;
      code?: unknown;
      message?: string;
      current?: Cell;
      seq?: number;
    };
    const message = refusal.message || "The table couldn't be saved.";
    if (refusal.code === "cell_changed")
      return { status: "changed", current: refusal.current ?? null };
    if (refusal.code === "table_changed") return { status: "moved", seq: refusal.seq ?? 0 };
    const { status } = refusal;
    if (status === undefined || status === 401 || status === 429 || status >= 500)
      return { status: "retryable", message };
    return { status: "refused", message };
  }
}

/** Show a table to a Page's readers. */
export const placeTable = (tableId: string, pageId: string) =>
  post(`/${tableId}/place`, { on: pageId });

export const tablePlaces = (tableId: string) =>
  post(`/${tableId}/places`, {}) as Promise<TablePlaces>;

export const tableHistory = (tableId: string) =>
  post(`/${tableId}/read`, { history: 50 }) as Promise<{ history: TableHistoryEntry[] }>;

/** Take back one edit. `kept` counts what someone has changed since. */
export const undoTableEdit = (tableId: string, seq: number) =>
  post(`/${tableId}`, { undo: seq }) as Promise<{ changed: boolean; kept: number }>;

/** What a table's deletion takes, and the token that confirms it. */
export type TableDeletePreview = {
  title: string;
  row_count: number;
  page_count: number;
  preview_token: string;
};
export const previewTableDelete = (tableId: string) =>
  post(`/${tableId}/delete`, { action: "preview" }) as Promise<TableDeletePreview>;
export const confirmTableDelete = (tableId: string, preview_token: string, nonce: string) =>
  post(`/${tableId}/delete`, { action: "confirm", preview_token, nonce });
