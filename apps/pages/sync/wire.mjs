// @ts-check
import { cbor } from "../shared/cbor.mjs";

// Frames between a browser and the Page host, CBOR in binary WebSocket frames.
//
// browser -> host  { t: "sync", doc, m, r }    m: Automerge sync message or null
//                  { t: "eph",  doc, e }       e: ephemeral envelope
// host -> browser  { t: "sync", doc, m, r?, heads, has }
//                     r echoes the frame it answers; absent on fan-out.
//                     heads are the host's after its last durable commit.
//                  { t: "refused", doc, r?, code, message, fatal }
//                  { t: "eph",  doc, e, sender }  sender is stamped by the host
//
// Documents are named by their canonical hex tree id: 64 hex digits, or 32 for a
// short (16-byte) Automerge document id. The host answers a frame
// only after any change it carried is durable, so a reply is the ack.

/**
 * @typedef {{
 *   kind: string;
 *   id: string;
 * }} FrameEndpoint
 */

/**
 * @typedef {{
 *   messageId: string;
 *   origin: FrameEndpoint;
 *   payload: Uint8Array;
 * }} EphemeralEnvelope
 */

/**
 * @typedef {{
 *   t: "sync";
 *   doc: string;
 *   m: Uint8Array | null;
 *   r?: number;
 *   heads?: string[];
 *   has?: boolean;
 * }} SyncWireFrame
 */

/**
 * @typedef {{
 *   t: "eph";
 *   doc: string;
 *   e: EphemeralEnvelope;
 *   sender?: FrameEndpoint;
 * }} EphemeralWireFrame
 */

/**
 * @typedef {{
 *   t: "refused";
 *   doc: string;
 *   r?: number;
 *   code: string;
 *   message: string;
 *   fatal: boolean;
 * }} RefusedWireFrame
 */

/** @typedef {SyncWireFrame | EphemeralWireFrame | RefusedWireFrame} WireFrame */

/**
 * @typedef {{
 *   code?: number;
 *   reason?: string;
 *   peer?: boolean;
 * }} CloseDetail
 */

/** @typedef {"unsupported_frame" | "frame_too_large"} WireRejectionReason */

/**
 * @typedef {{
 *   readonly closed: boolean;
 *   send(frame: WireFrame): void;
 *   onMessage(handler: (frame: WireFrame) => void): void;
 *   onClose(handler: (detail?: CloseDetail) => void): void;
 *   close(code?: number, reason?: string): void;
 * }} WireTransport
 */

/**
 * Minimal WebSocket surface accepted by `socketTransport` (browser, workerd, or celld).
 * @typedef {{
 *   binaryType: string;
 *   readyState?: number;
 *   send(data: Uint8Array<ArrayBuffer> | ArrayBuffer): void;
 *   close(code?: number, reason?: string): void;
 *   addEventListener(type: "message", listener: (event: { data: unknown }) => void): void;
 *   addEventListener(type: "close", listener: (event: { code?: number; reason?: string }) => void): void;
 *   addEventListener(type: "error", listener: (event: unknown) => void): void;
 * }} WireSocket
 */

/**
 * Minimal send/close socket surface for Cloudflare/celld hibernatable WebSockets.
 * @typedef {{
 *   send(data: Uint8Array | ArrayBuffer): void;
 *   close(code?: number, reason?: string): void;
 * }} HibernatingSocket
 */

/**
 * @typedef {{
 *   maxFrameBytes?: number;
 *   onRejected?: (reason: WireRejectionReason) => void;
 * }} TransportOptions
 */

/**
 * @typedef {{
 *   transport: WireTransport;
 *   deliverMessage(data: unknown): WireFrame | undefined;
 *   deliverClose(code?: number, reason?: string): void;
 *   deliverError(): void;
 * }} HibernatingTransportController
 */

/**
 * @typedef {{
 *   aToB: number;
 *   bToA: number;
 *   framesAToB: number;
 *   framesBToA: number;
 * }} FramePipeStats
 */

/**
 * @typedef {WireTransport & {
 *   peer: FramePipeEnd | null;
 *   closed: boolean;
 *   closing: boolean;
 *   closeCode?: number;
 *   closeReason?: string;
 *   messages: Set<(frame: WireFrame) => void>;
 *   closes: Set<(detail?: CloseDetail) => void>;
 * }} FramePipeEnd
 */

export const MAX_FRAME_BYTES = 32 * 1024 * 1024;
const DOC = /^(?:[0-9a-f]{32}|[0-9a-f]{64})$/;

/**
 * @param {WireFrame | Record<string, unknown>} frame
 * @returns {Uint8Array<ArrayBuffer>}
 */
export const encodeFrame = (frame) => new Uint8Array(cbor.encode(frame));

/**
 * @param {unknown} value
 * @returns {Uint8Array | null}
 */
const bytes = (value) =>
  value instanceof Uint8Array
    ? new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
    : null;

/**
 * Decode and check a frame. Returns null for anything malformed.
 * @param {Uint8Array} data
 * @returns {WireFrame | null}
 */
export function decodeFrame(data) {
  /** @type {unknown} */
  let raw;
  try {
    raw = cbor.decode(data);
  } catch {
    return null;
  }
  if (!raw || typeof raw !== "object") return null;
  const frame = /** @type {Record<string, unknown>} */ (raw);
  if (typeof frame.doc !== "string" || !DOC.test(frame.doc)) return null;
  if (frame.r !== undefined && (typeof frame.r !== "number" || !Number.isSafeInteger(frame.r)))
    return null;
  const r = frame.r;
  if (frame.t === "sync") {
    const m = frame.m === null || frame.m === undefined ? null : bytes(frame.m);
    if (frame.m && !m) return null;
    const heads = Array.isArray(frame.heads)
      ? frame.heads.filter(/** @returns {h is string} */ (h) => typeof h === "string")
      : undefined;
    return {
      t: "sync",
      doc: frame.doc,
      m,
      r,
      heads,
      has: /** @type {boolean | undefined} */ (frame.has),
    };
  }
  if (frame.t === "eph") {
    const e =
      frame.e && typeof frame.e === "object"
        ? /** @type {Record<string, unknown>} */ (frame.e)
        : null;
    const payload = bytes(e?.payload);
    const rawOrigin =
      e?.origin && typeof e.origin === "object"
        ? /** @type {Record<string, unknown>} */ (e.origin)
        : null;
    if (!payload || typeof e?.messageId !== "string" || typeof rawOrigin?.id !== "string")
      return null;
    const origin = { kind: String(rawOrigin.kind ?? ""), id: rawOrigin.id };
    const rawSender =
      frame.sender && typeof frame.sender === "object"
        ? /** @type {Record<string, unknown>} */ (frame.sender)
        : null;
    const sender =
      rawSender && typeof rawSender.id === "string"
        ? { kind: String(rawSender.kind ?? ""), id: rawSender.id }
        : undefined;
    return {
      t: "eph",
      doc: frame.doc,
      e: { messageId: e.messageId, origin, payload },
      sender,
    };
  }
  if (frame.t === "refused") {
    return {
      t: "refused",
      doc: frame.doc,
      r,
      code: String(frame.code ?? ""),
      message: String(frame.message ?? ""),
      fatal: frame.fatal === true,
    };
  }
  return null;
}

/**
 * Frame transport over a WebSocket (browser, workerd or celld). Malformed or
 * oversized input closes the socket with 4400 `request_rejected`.
 * @param {WireSocket} socket
 * @param {TransportOptions} [options]
 * @returns {WireTransport}
 */
export function socketTransport(
  socket,
  { maxFrameBytes = MAX_FRAME_BYTES, onRejected = () => {} } = {},
) {
  /** @type {Set<(frame: WireFrame) => void>} */
  const messages = new Set();
  /** @type {Set<(detail?: CloseDetail) => void>} */
  const closes = new Set();
  let closed = false;
  /** @type {CloseDetail | null} */
  let pendingClose = null;
  /** @type {CloseDetail} */
  let closeDetail = {};
  socket.binaryType = "arraybuffer";
  /** @param {CloseDetail} [detail] */
  const finish = (detail = {}) => {
    if (closed) return;
    closed = true;
    closeDetail = detail;
    for (const h of closes) h(detail);
  };
  /** @type {WireTransport} */
  const transport = {
    get closed() {
      return closed;
    },
    send(frame) {
      if (
        closed ||
        (typeof socket.readyState === "number" &&
          (socket.readyState === 2 || socket.readyState === 3))
      )
        return;
      try {
        socket.send(encodeFrame(frame));
      } catch {
        finish({ code: 1006, reason: "send_failed" });
      }
    },
    onMessage(handler) {
      messages.add(handler);
    },
    onClose(handler) {
      if (closed) handler(closeDetail);
      else closes.add(handler);
    },
    close(code = 1000, reason = "Disconnected") {
      const detail = { code, reason };
      pendingClose = detail;
      try {
        socket.close(code, reason);
      } catch {
        /* Already closed. */
      }
      finish(detail);
    },
  };
  socket.addEventListener("message", ({ data }) => {
    if (closed) return;
    const raw =
      data instanceof ArrayBuffer
        ? new Uint8Array(data)
        : ArrayBuffer.isView(data)
          ? bytes(data)
          : null;
    const frame = raw && raw.byteLength <= maxFrameBytes ? decodeFrame(raw) : null;
    if (!frame) {
      onRejected(
        !raw
          ? "unsupported_frame"
          : raw.byteLength > maxFrameBytes
            ? "frame_too_large"
            : "unsupported_frame",
      );
      return transport.close(4400, "request_rejected");
    }
    for (const h of messages) h(frame);
  });
  socket.addEventListener("close", (event) =>
    finish(pendingClose ?? { code: event?.code, reason: event?.reason, peer: true }),
  );
  socket.addEventListener("error", () => finish(pendingClose ?? { code: 1006, reason: "error" }));
  return transport;
}

/**
 * SyncHost transport for a Cloudflare/celld hibernatable WebSocket accepted
 * via `ctx.acceptWebSocket(socket)`. Events arrive through Durable Object
 * methods (`webSocketMessage`, `webSocketClose`, `webSocketError`) and are
 * forwarded via the returned controller. `deliverMessage` returns the frame
 * it handed to the transport's handlers, or undefined for a closed socket
 * or a frame it refused.
 * @param {HibernatingSocket} socket
 * @param {TransportOptions} [options]
 * @returns {HibernatingTransportController}
 */
export function hibernatingSocketTransport(
  socket,
  { maxFrameBytes = MAX_FRAME_BYTES, onRejected = () => {} } = {},
) {
  /** @type {Set<(frame: WireFrame) => void>} */
  const messages = new Set();
  /** @type {Set<(detail?: CloseDetail) => void>} */
  const closes = new Set();
  let closed = false;
  /** @type {CloseDetail | null} */
  let pendingClose = null;
  /** @type {CloseDetail} */
  let closeDetail = {};
  /** @param {CloseDetail} [detail] */
  const finish = (detail = {}) => {
    if (closed) return;
    closed = true;
    closeDetail = detail;
    for (const h of closes) h(detail);
  };
  /** @type {WireTransport} */
  const transport = {
    get closed() {
      return closed;
    },
    send(frame) {
      if (closed) return;
      try {
        socket.send(encodeFrame(frame));
      } catch {
        finish({ code: 1006, reason: "send_failed" });
      }
    },
    onMessage(handler) {
      messages.add(handler);
    },
    onClose(handler) {
      if (closed) handler(closeDetail);
      else closes.add(handler);
    },
    close(code = 1000, reason = "Disconnected") {
      const detail = { code, reason };
      pendingClose = detail;
      try {
        socket.close(code, reason);
      } catch {
        /* Already closed. */
      }
      finish(detail);
    },
  };
  return {
    transport,
    deliverMessage(data) {
      if (closed) return undefined;
      const raw =
        data instanceof ArrayBuffer
          ? new Uint8Array(data)
          : ArrayBuffer.isView(data)
            ? bytes(data)
            : null;
      const frame = raw && raw.byteLength <= maxFrameBytes ? decodeFrame(raw) : null;
      if (!frame) {
        try {
          onRejected(
            !raw
              ? "unsupported_frame"
              : raw.byteLength > maxFrameBytes
                ? "frame_too_large"
                : "unsupported_frame",
          );
        } catch {
          /* Telemetry must never prevent rejecting a malformed frame. */
        }
        transport.close(4400, "request_rejected");
        return undefined;
      }
      for (const h of messages) h(frame);
      return frame;
    },
    deliverClose(code, reason) {
      finish(pendingClose ?? { code, reason, peer: true });
    },
    deliverError() {
      finish(pendingClose ?? { code: 1006, reason: "error" });
    },
  };
}

/**
 * An in-process transport pair for tests and benchmarks in place of a socket.
 * Frames go through the same codec
 * and arrive asynchronously, in order. Bytes and frames are counted.
 * @returns {{ client: FramePipeEnd; host: FramePipeEnd; stats: FramePipeStats }}
 */
export function framePipe() {
  /** @type {FramePipeStats} */
  const stats = { aToB: 0, bToA: 0, framesAToB: 0, framesBToA: 0 };
  /**
   * @param {"aToB" | "bToA"} bytesKey
   * @param {"framesAToB" | "framesBToA"} framesKey
   * @returns {FramePipeEnd}
   */
  const end = (bytesKey, framesKey) => {
    /** @type {FramePipeEnd} */
    const self = {
      peer: null,
      closed: false,
      closing: false,
      messages: new Set(),
      closes: new Set(),
      send(frame) {
        if (self.closed || self.closing) return;
        const encoded = encodeFrame(frame);
        stats[bytesKey] += encoded.byteLength;
        stats[framesKey]++;
        const peer = self.peer;
        setTimeout(() => {
          if (!peer || peer.closed) return;
          const decoded = decodeFrame(encoded);
          if (!decoded) return;
          for (const h of peer.messages) h(decoded);
        }, 0);
      },
      onMessage(handler) {
        self.messages.add(handler);
      },
      onClose(handler) {
        if (self.closed) handler();
        else self.closes.add(handler);
      },
      // Like a WebSocket close: frames already sent are still delivered.
      close(code = 1000, reason = "Disconnected") {
        if (self.closing) return;
        const peer = self.peer;
        if (!peer) return;
        self.closing = peer.closing = true;
        self.closeCode = peer.closeCode = code;
        self.closeReason = peer.closeReason = reason;
        setTimeout(() => {
          for (const e of [self, peer]) {
            if (e.closed) continue;
            e.closed = true;
            for (const h of e.closes) h();
          }
        }, 0);
      },
    };
    return self;
  };
  const client = end("aToB", "framesAToB");
  const host = end("bToA", "framesBToA");
  client.peer = host;
  host.peer = client;
  return { client, host, stats };
}
