// What a view gets for each bound file, from `model.get(alias)` and
// from `import f from "data/<alias>"`. Its members are Observable
// FileAttachment's where they overlap, and Blob's for slice:
// - name (the data alias), mimeType, size: known at mount, nothing fetched;
// - arrayBuffer(), text(), json(): the whole file, read once per file object
//   and shared by all three. arrayBuffer() gives a fresh copy on each call,
//   so a view that writes to one cannot change what text() or json() read;
// - parquet(): the file as a table (table.ts), decoded by the parent. It
//   takes no options yet, and one passed is refused rather than ignored;
// - csv(): the file parsed as CSV by the parent, as rows (table.ts
//   columnRows) with typed values. It takes no options, {} or
//   { typed: true }; any other is refused rather than ignored;
// - slice(start, end): a range object {size, arrayBuffer(), text()} over
//   that span, clamped as Blob.slice clamps, read with one range request on
//   first use.
// byteLength and read(offset, length, signal) make the file a Sift byte
// source, so a view can pass it to Sift's loadTableFile.
// text(), json(), parquet() and csv() return the same promise on each call
// while it is pending and after it resolves; after a rejection, the next
// call asks again.
// Nothing reaches the parent until a member is called. Once `lifetime`
// ends, when the name gets a new file, every pending and later call rejects
// as aborted.
import { receiveFile, type FileDescriptor } from "./byte-source.ts";
import { columnRows, columnTable } from "./table.ts";
import type { FileObject, FileRange } from "./types.ts";

const record = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object";

const MAX_MEDIA_TYPE = 255;

/**
 * Whether `descriptor` is a bound file as the parent describes it:
 * {mimeType, size, port}.
 */
export function isFileDescriptor(descriptor: unknown): descriptor is FileDescriptor {
  return (
    record(descriptor) &&
    typeof descriptor.mimeType === "string" &&
    descriptor.mimeType.length <= MAX_MEDIA_TYPE &&
    typeof descriptor.size === "number" &&
    Number.isSafeInteger(descriptor.size) &&
    descriptor.size >= 0 &&
    record(descriptor.port) &&
    typeof descriptor.port.postMessage === "function"
  );
}

// Every file object this frame made: a JSON value of the same shape is not one.
const fileObjects = new WeakSet<object>();
/** Whether `value` is a file object fileObject returned. */
export const isFileObject = (value: unknown): value is FileObject =>
  typeof value === "object" && value !== null && fileObjects.has(value);

// Blob.slice's clamping: an integer offset, counted from the end when
// negative, kept within [0, size].
const clamp = (value: unknown, fallback: number, size: number): number => {
  if (value === undefined) return fallback;
  const offset = Math.trunc(Number(value)) || 0;
  return offset < 0 ? Math.max(size + offset, 0) : Math.min(offset, size);
};

// Why csv() refuses `options`, or null. Its values are always typed, so its
// one options object may be empty or { typed: true }; typed set to anything
// else, or any other key, is refused.
const CSV_OPTIONS = "call it with no options or { typed: true }.";
function csvRefusal(options: unknown[]): string | null {
  if (options.length > 1) return `csv() takes one options object; ${CSV_OPTIONS}`;
  const [given] = options;
  if (given === undefined) return null;
  if (!given || typeof given !== "object" || Array.isArray(given))
    return `csv() takes an options object; ${CSV_OPTIONS}`;
  for (const key of Object.keys(given))
    if (key !== "typed") return `csv() has no ${key.slice(0, 40)} option; ${CSV_OPTIONS}`;
  if ("typed" in given && given.typed !== true)
    return `csv() always types its values, so its typed option must be true; ${CSV_OPTIONS}`;
  return null;
}

const copy = (bytes: Uint8Array): ArrayBuffer => bytes.slice().buffer;
const decode = (bytes: Uint8Array): string => new TextDecoder().decode(bytes);

/**
 * The file object for alias `name` over `descriptor`, alive until
 * `lifetime` ends. Throws for a descriptor isFileDescriptor refuses, and
 * closes any port it carries.
 */
export function fileObject(name: string, descriptor: unknown, lifetime: AbortSignal): FileObject {
  if (!isFileDescriptor(descriptor)) {
    if (
      record(descriptor) &&
      record(descriptor.port) &&
      typeof descriptor.port.close === "function"
    )
      descriptor.port.close();
    throw Error("Invalid data input.");
  }
  const { mimeType, size } = descriptor;
  const port = receiveFile(descriptor, lifetime);
  // Each member keeps the promise `start` gives while it is pending and once
  // it resolves; a rejected one is dropped, so the next call asks again.
  // Once the file object ends, every call rejects as aborted.
  const live = <T>(start: () => Promise<T>): (() => Promise<T>) => {
    let promise: Promise<T> | undefined;
    return () => {
      if (lifetime.aborted) return Promise.reject(lifetime.reason);
      if (!promise) {
        const started = start();
        promise = started;
        started.catch(() => {
          if (promise === started) promise = undefined;
        });
      }
      return promise;
    };
  };
  const formatRefusal = (kind: "JSON" | "text") => {
    if (mimeType === "application/vnd.apache.parquet")
      return `${name} is Parquet (${mimeType}), not ${kind}. Use useData(${JSON.stringify(name)}) or await model.get(${JSON.stringify(name)}).parquet().`;
    if (kind === "JSON" && (mimeType === "text/csv" || mimeType.startsWith("text/csv;")))
      return `${name} is CSV (${mimeType}), not JSON. Use useData(${JSON.stringify(name)}) or await model.get(${JSON.stringify(name)}).csv().`;
    return null;
  };
  const whole = live(() => port.request({ kind: "bytes" }));
  const text = live(() => {
    const refused = formatRefusal("text");
    return refused ? Promise.reject(Error(refused)) : whole().then(decode);
  });
  const json = live(() => {
    const refused = formatRefusal("JSON");
    return refused
      ? Promise.reject(Error(refused))
      : text().then((value) => JSON.parse(value) as unknown);
  });
  const table = live(() => port.request({ kind: "columns", format: "parquet" }).then(columnTable));
  const rows = live(() => port.request({ kind: "columns", format: "csv" }).then(columnRows));
  const range = (start?: number, end?: number): FileRange => {
    const from = clamp(start, 0, size);
    const length = Math.max(clamp(end, size, size) - from, 0);
    const bytes = live(() =>
      length
        ? port.request({ kind: "range", offset: from, length })
        : Promise.resolve(new Uint8Array()),
    );
    const rangeText = live(() => bytes().then(decode));
    return Object.freeze({
      size: length,
      arrayBuffer: () => bytes().then(copy),
      text: rangeText,
    });
  };
  const file = Object.freeze({
    name,
    mimeType,
    size,
    byteLength: size,
    read: (offset: number, length: number, signal?: AbortSignal) =>
      port.request({ kind: "range", offset, length }, signal),
    arrayBuffer: () => whole().then(copy),
    text,
    json,
    parquet(...options: unknown[]) {
      if (options.length)
        return Promise.reject(Error("parquet() takes no options yet; call it with none."));
      return table();
    },
    csv(...options: unknown[]) {
      const refused = csvRefusal(options);
      if (refused) return Promise.reject(Error(refused));
      return rows();
    },
    slice: range,
  });
  fileObjects.add(file);
  return file;
}
