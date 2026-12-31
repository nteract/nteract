/** Requests a tab sends to a live table's object (worker/table-tools.ts). */
import { request } from "./request.ts";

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

const post = (path: string, body: unknown) =>
  request(`/api/tables${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });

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
