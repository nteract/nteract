// Read-only previews of authenticated source bytes. Never import JavaScript or
// attach source CSS to the Page; both are rendered as text.
import { Observable, distinctUntilChanged, map, of, scan, switchMap } from "rxjs";
import { csvHeaderProblem } from "./csv-header.ts";
import { sameVersion } from "./page-source-store.ts";
import { fetchOutputAsset } from "./output-assets.ts";
import { Store } from "./store.ts";

export type SourceVersion = import("./page-source-store.ts").SourceVersion;
export type SourcePreviewData =
  | {
      kind: "json";
      summary: string;
      fields: [string, string][];
      more: number;
      text: string;
      truncated: boolean;
      size: number;
    }
  | {
      kind: "csv";
      header: string[];
      rows: string[][];
      moreRows: number;
      moreColumns: number;
      size: number;
    }
  | { kind: "text"; text: string; truncated: boolean; size: number }
  | { kind: "audio"; bytes: Uint8Array; size: number }
  | { kind: "binary"; size: number; hex: string; truncated: boolean };
export type SourcePreviewState =
  | { name: "loading"; version: SourceVersion | null }
  | { name: "unavailable"; version: null }
  | { name: "failed"; version: SourceVersion; message: string }
  | { name: "ready"; version: SourceVersion; preview: SourcePreviewData };
export type SourcePreviewEvent =
  | { type: "missing" }
  | { type: "load"; version: SourceVersion }
  | { type: "failed"; assetId: string; message: string }
  | { type: "loaded"; assetId: string; preview: SourcePreviewData };
export type SourcePreviewSession = {
  pageId: string;
  pageSources: {
    versions: (ids: Iterable<string>) => Observable<Record<string, SourceVersion | null>>;
  };
};

export const TEXT_PREVIEW_LIMIT = 16000;
// A CSV preview shows the header and at most this many rows and columns.
export const CSV_PREVIEW_ROWS = 20;
export const CSV_PREVIEW_COLUMNS = 12;
// A cell longer than this shows its start.
const CSV_PREVIEW_CELL = 200;
export const SOURCE_PREVIEW_TYPES = [
  "application/json",
  "text/csv",
  "text/javascript",
  "text/css",
  "audio/wav",
  "application/octet-stream",
];

export const initialPreview: SourcePreviewState = { name: "loading", version: null };

export function previewTransition(
  state: SourcePreviewState,
  event: SourcePreviewEvent,
): SourcePreviewState {
  if (event.type === "missing") return { name: "unavailable", version: null };
  if (event.type === "load") return { name: "loading", version: event.version };
  if (state.name !== "loading" || !state.version || state.version.asset_id !== event.assetId)
    return state;
  if (event.type === "failed")
    return { name: "failed", version: state.version, message: event.message };
  if (event.type === "loaded")
    return { name: "ready", version: state.version, preview: event.preview };
  return state;
}

export function previewOf({
  bytes,
  mediaType,
}: {
  bytes: Uint8Array;
  mediaType: string;
}): SourcePreviewData {
  if (mediaType === "application/json") {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);

    const value: unknown = JSON.parse(text);

    const describe = (item: unknown): string => {
      if (Array.isArray(item)) return item.length === 1 ? "1 item" : `${item.length} items`;
      if (item === null) return "null";
      if (typeof item === "object") {
        const count = Object.keys(item).length;
        return count === 1 ? "1 field" : `${count} fields`;
      }
      return typeof item;
    };
    const record =
      value !== null && typeof value === "object" && !Array.isArray(value)
        ? (value as Record<string, unknown>)
        : null;
    const keys = record ? Object.keys(record) : [];
    return {
      kind: "json",
      summary: describe(value),
      fields: keys.slice(0, 8).map((key) => [key, describe(record?.[key])]),
      more: Math.max(0, keys.length - 8),
      text: text.slice(0, TEXT_PREVIEW_LIMIT),
      truncated: text.length > TEXT_PREVIEW_LIMIT,
      size: bytes.byteLength,
    };
  }
  if (mediaType === "text/csv") return csvPreview(bytes);
  if (mediaType === "text/javascript" || mediaType === "text/css") {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return {
      kind: "text",
      text: text.slice(0, TEXT_PREVIEW_LIMIT),
      truncated: text.length > TEXT_PREVIEW_LIMIT,
      size: bytes.byteLength,
    };
  }
  if (mediaType === "audio/wav") return { kind: "audio", bytes, size: bytes.byteLength };
  return {
    kind: "binary",
    size: bytes.byteLength,
    hex: [...bytes.subarray(0, 64)].map((b) => b.toString(16).padStart(2, "0")).join(" "),
    truncated: bytes.byteLength > 64,
  };
}

/**
 * The header and first rows of a comma-separated UTF-8 file, as text: the
 * values a reader sees in the file, not the types a view reads. The whole
 * file is walked once, so a quote left open or a row with another number of
 * fields than the header is a plain error rather than a partial table. A
 * header csv-header.ts refuses is an error here too, as it is for views.
 */
function csvPreview(bytes: Uint8Array): Extract<SourcePreviewData, { kind: "csv" }> {
  const unreadable = (why: string) => Error(`This CSV can't be previewed: ${why}`);
  let text;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw unreadable("it isn't UTF-8 text.");
  }
  if (text.startsWith("﻿")) text = text.slice(1);

  const records: string[][] = [];
  let count = 0;
  let width = -1;

  let fields: string[] = [];
  let field = "";
  let quoted = false;
  let started = false;
  let line = 1;
  const endRecord = () => {
    fields.push(field);
    field = "";
    if (width === -1) {
      width = fields.length;
      const problem = csvHeaderProblem(fields);
      if (problem) throw unreadable(problem);
    } else if (fields.length !== width)
      throw unreadable(`row ${count} has ${fields.length} fields; the header has ${width}.`);
    if (records.length <= CSV_PREVIEW_ROWS)
      records.push(
        fields.slice(0, CSV_PREVIEW_COLUMNS).map((value) => value.slice(0, CSV_PREVIEW_CELL)),
      );
    count++;
    fields = [];
  };
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') {
        field += '"';
        i++;
      } else if (c === '"') quoted = false;
      else {
        if (c === "\n") line++;
        field += c;
      }
    } else if (c === '"' && field === "") quoted = true;
    else if (c === ",") {
      fields.push(field);
      field = "";
    } else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      line++;
      // A blank line is no record, as the parser that views use reads it.
      if (started) endRecord();
      started = false;
      continue;
    } else field += c;
    started = true;
  }
  if (quoted) throw unreadable(`a quoted field opened before line ${line} never closes.`);
  if (started) endRecord();
  if (!count) throw unreadable("it has no header row.");
  const [header, ...rows] = records;
  return {
    kind: "csv",
    header,
    rows,
    moreRows: Math.max(0, count - 1 - rows.length),
    moreColumns: Math.max(0, width - CSV_PREVIEW_COLUMNS),
    size: bytes.byteLength,
  };
}

export function sourcePreviewStore(
  session: SourcePreviewSession,
  sourceId: string,
  read: typeof fetchOutputAsset = fetchOutputAsset,
): { store: Store<SourcePreviewState>; start: () => () => void } {
  const store: Store<SourcePreviewState> = new Store(initialPreview);
  return {
    store,
    start() {
      const subscription = session.pageSources
        .versions([sourceId])
        .pipe(
          map((versions) => versions[sourceId]),
          distinctUntilChanged(sameVersion),
          switchMap((version) =>
            !version || !SOURCE_PREVIEW_TYPES.includes(version.media_type)
              ? of({ type: "missing" } as SourcePreviewEvent)
              : new Observable((subscriber: import("rxjs").Subscriber<SourcePreviewEvent>) => {
                  const controller = new AbortController();
                  subscriber.next({ type: "load", version });
                  Promise.resolve()
                    .then(() => read(session.pageId, version, { signal: controller.signal }))
                    .then((asset) => {
                      if (controller.signal.aborted) return;
                      subscriber.next({
                        type: "loaded",
                        assetId: version.asset_id,
                        preview: previewOf(asset),
                      });
                      subscriber.complete();
                    })
                    .catch((error) => {
                      const message =
                        error !== null &&
                        typeof error === "object" &&
                        "message" in error &&
                        typeof (error as { message?: unknown }).message === "string"
                          ? (error as { message: string }).message
                          : "";
                      subscriber.next({
                        type: "failed",
                        assetId: version.asset_id,
                        message: message || "Couldn't load this source.",
                      });
                      subscriber.complete();
                    });
                  return () => controller.abort();
                }),
          ),
          scan(previewTransition, initialPreview),
        )
        .subscribe((value) => store.update(() => value));
      return () => {
        subscription.unsubscribe();
        store.update(() => initialPreview);
      };
    },
  };
}
