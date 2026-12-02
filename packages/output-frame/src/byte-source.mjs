// @ts-check
import { checkColumnSet, copyColumnSet } from "./column-set.mjs";
import { createReadBudget } from "./read-budget.mjs";
import { createWholeFiles } from "./whole-file-total.mjs";

// One port per bound file. The frame asks it for one thing per request, on a
// dedicated reply port, and nothing crosses until it asks:
// - {kind: "range", offset, length}: that span of the file, as {bytes};
// - {kind: "bytes"}: the whole file, as {bytes}, at most WHOLE_FILE_LIMIT;
// - {kind: "columns", format}: the file read as a table in `format`, one of
//   TABLE_FORMATS, as the ColumnSet {columns}, its typed arrays transferred.
// Any other reply is {error}. Any message on a reply port cancels that
// request; cancelling it cannot cancel another. Every request of every kind
// counts as one read in the view's one read budget (read-budget.mjs): a read
// past it waits its turn, and only a read that finds the waiting list full
// is refused. Without a budget, the file gets one of its own.
// "bytes" and "columns" are whole reads. "bytes", and "columns" in each
// format, runs at most once at a time and is delivered at most once per
// exposed file (whole-file-total.mjs).
export const REQUEST_KINDS = Object.freeze(["range", "bytes", "columns"]);
// The formats a "columns" request may name.
export const TABLE_FORMATS = Object.freeze(["parquet", "csv"]);
const NOT_A_TABLE = Object.freeze({
  parquet: "This file is not Parquet.",
  csv: "This file is not CSV.",
});

// The whole-read share a request holds: "bytes", a table format, or null
// for a range.
/** @typedef {import("./index.js").FileInput} FileInput */
/** @typedef {import("./index.js").ColumnSet} ColumnSet */
/** @typedef {{kind:"range"; offset:number;length:number} | {kind:"bytes"}} BytesRequest */
/** @typedef {{kind:"columns";format: import("./index.js").TableFormat}} ColumnRequest */
/** @typedef {BytesRequest|ColumnRequest} FileRequest */
/** @typedef {ReturnType<ReturnType<typeof createWholeFiles>["file"]>} Shares */
/** @typedef {{mimeType:string;size:number;port:MessagePort}} FileDescriptor */
/** @param {FileRequest} request */
const shareOf = (request) =>
  request.kind === "columns" ? request.format : request.kind === "bytes" ? "bytes" : null;
// The largest file a whole-file request reads.
export const WHOLE_FILE_LIMIT = 5 * 1024 * 1024;

/** @param {unknown} value
 * @returns {value is Record<string, unknown>} */
const record = (value) => value !== null && typeof value === "object";

/** Validate a port request before it reaches the budget and reserve its whole-file share.
 * @param {unknown} value
 * @param {FileInput} file
 * @param {Shares} shares
 * @returns {FileRequest | string} */
function admit(value, file, shares) {
  if (!record(value)) return "Invalid file request.";
  switch (value.kind) {
    case "range": {
      const { offset, length } = value;
      if (
        typeof offset !== "number" ||
        typeof length !== "number" ||
        !Number.isSafeInteger(offset) ||
        offset < 0 ||
        !Number.isSafeInteger(length) ||
        length < 0 ||
        length > file.byteLength - offset
      )
        return "Invalid file read.";
      return { kind: "range", offset, length };
    }
    case "columns": {
      const format = value.format;
      if (format !== "parquet" && format !== "csv") return "Invalid file request.";
      if (typeof file.columns !== "function") return NOT_A_TABLE[format];
      return shares.reserve(format) ?? { kind: "columns", format };
    }
    case "bytes":
      if (file.byteLength > WHOLE_FILE_LIMIT)
        return `This file is larger than ${WHOLE_FILE_LIMIT / (1024 * 1024)} MiB; read it in ranges with slice(start, end).`;
      return shares.reserve("bytes") ?? { kind: "bytes" };
    default:
      return "Invalid file request.";
  }
}

// The answer to one admitted request, and the buffers to transfer with it.
/** @param {FileRequest} request
 * @param {FileInput} file
 * @param {AbortSignal} signal
 * @returns {Promise<[{bytes:Uint8Array}|{columns:ColumnSet}, Transferable[]]>} */
async function answer(request, file, signal) {
  if (request.kind === "range") {
    const bytes = await file.read(request.offset, request.length, signal);
    signal.throwIfAborted();
    if (!(bytes instanceof Uint8Array) || bytes.byteLength !== request.length)
      throw Error("Incomplete file read.");
    // Only transfer the requested span, including for non-dedicated buffers.
    const own = new Uint8Array(bytes);
    return [{ bytes: own }, [own.buffer]];
  }
  if (request.kind === "bytes") {
    const bytes = await file.bytes(signal);
    signal.throwIfAborted();
    if (!(bytes instanceof Uint8Array) || bytes.byteLength !== file.byteLength)
      throw Error("Incomplete file read.");
    const own = new Uint8Array(bytes);
    return [{ bytes: own }, [own.buffer]];
  }
  // The embedder checks a ColumnSet once, when it decodes it, and the frame
  // checks what it receives; copying it reads only its typed arrays.
  if (!file.columns) throw Error(NOT_A_TABLE[request.format]);
  const columns = await file.columns(request.format, signal);
  signal.throwIfAborted();
  const [copy, transfer] = copyColumnSet(columns);
  return [{ columns: copy }, transfer];
}

/** Serve `file` ({mimeType, byteLength, read, bytes, columns?}) on a new
 * port until `lifetime` ends. `columns(format, signal)` reads the file as a
 * table in that format, or rejects when it cannot; without it, every
 * "columns" request is refused. `shares` holds this file's whole-read shares
 * (createWholeFiles in whole-file-total.mjs): reserve(share) answers null
 * when a whole read may start, or why not; delivered(share) and
 * failed(share) report how it ended. Without them, the file keeps shares of its own.
 * Returns the descriptor the frame receives: {mimeType, size, port}.
 * @param {FileInput} file
 * @param {AbortSignal} lifetime */
export function exposeFile(
  file,
  lifetime,
  budget = createReadBudget({ lifetime }),
  shares = createWholeFiles(Infinity).file("file", file.byteLength),
) {
  const { port1, port2 } = new MessageChannel();
  lifetime.addEventListener("abort", () => port1.close(), { once: true });
  port1.onmessage = ({ data, ports }) => {
    const [reply] = ports;
    if (!reply) return;
    const request = admit(data, file, shares);
    if (typeof request === "string") {
      reply.postMessage({ error: request });
      reply.close();
      return;
    }
    const controller = new AbortController();
    const signal = AbortSignal.any([lifetime, controller.signal]);
    reply.onmessage = () => controller.abort();
    // A whole read's share ends once: delivered, or failed (refused by the
    // budget, cancelled while queued or in flight, or an error).
    const share = shareOf(request);
    let ended = share === null;
    /** @param {boolean} delivered */
    const end = (delivered) => {
      if (ended || !share) return;
      ended = true;
      if (delivered) shares.delivered(share);
      else shares.failed(share);
    };
    const failed = () => end(false);
    let started = false;
    // A request cancelled while it waits gets no reply.
    signal.addEventListener(
      "abort",
      () => {
        if (started) return;
        failed();
        reply.close();
      },
      { once: true },
    );
    const admitted = budget.schedule(signal, async (settle) => {
      started = true;
      try {
        const [message, transfer] = await answer(request, file, signal);
        end(true);
        reply.postMessage(message, transfer);
      } catch (error) {
        failed();
        if (!signal.aborted)
          reply.postMessage({
            error: String(error instanceof Error ? error.message : error).slice(0, 240),
          });
      } finally {
        settle();
        reply.close();
      }
    });
    if (!admitted) {
      failed();
      if (!signal.aborted) reply.postMessage({ error: "Too many file reads are waiting." });
      reply.close();
    }
  };
  return { mimeType: file.mimeType, size: file.byteLength, port: port2 };
}

// The value of a reply to `request` on a file of `size` bytes, or why it is
// not one.
/** @param {FileRequest} request
 * @param {unknown} value
 * @param {number} size */
function replyValue(request, value, size) {
  const data = record(value) ? value : undefined;
  if (typeof data?.error === "string") throw Error(data.error.slice(0, 240));
  if (request.kind === "columns") return checkColumnSet(data?.columns);
  const expected = request.kind === "range" ? request.length : size;
  if (!(data?.bytes instanceof Uint8Array) || data.bytes.byteLength !== expected)
    throw Error("Invalid file reply.");
  return data.bytes;
}

/** The frame's end of a file port: `request(message, signal)` sends one
 * request and resolves with its bytes or checked ColumnSet. Requests reject
 * as aborted once `signal` or `lifetime` ends.
 * @param {Pick<FileDescriptor, "size"|"port">} descriptor
 * @param {AbortSignal} lifetime */
export function receiveFile({ size, port }, lifetime) {
  lifetime.addEventListener("abort", () => port.close(), { once: true });
  /** @overload
   * @param {BytesRequest} message
   * @param {AbortSignal} [signal]
   * @returns {Promise<Uint8Array>} */
  /** @overload
   * @param {ColumnRequest} message
   * @param {AbortSignal} [signal]
   * @returns {Promise<ColumnSet>} */
  /** @param {FileRequest} message
   * @param {AbortSignal} [signal]
   * @returns {Promise<Uint8Array|ColumnSet>} */
  async function request(message, signal) {
    const cancel = signal ? AbortSignal.any([signal, lifetime]) : lifetime;
    cancel.throwIfAborted();
    const { port1, port2 } = new MessageChannel();
    return new Promise((resolve, reject) => {
      const abort = () => {
        port1.postMessage("cancel");
        port1.close();
        reject(cancel.reason);
      };
      cancel.addEventListener("abort", abort, { once: true });
      port1.onmessage = ({ data }) => {
        cancel.removeEventListener("abort", abort);
        port1.close();
        try {
          resolve(replyValue(message, data, size));
        } catch (error) {
          reject(error);
        }
      };
      port.postMessage(message, [port2]);
    });
  }
  return { request };
}
