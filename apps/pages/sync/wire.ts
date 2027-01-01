import { cbor } from "../shared/cbor.ts";

// Frames between a browser and the Page host, CBOR in binary WebSocket frames.
//
// browser -> host  { t: "sync",  doc, m, r }       m: Automerge sync message or null
//                  { t: "eph",   doc, e }          e: ephemeral envelope
//                  { t: "state", doc, r, op }      op: plain view-state write
// host -> browser  { t: "sync",  doc, m, r?, heads, has }
//                     r echoes the frame it answers; absent on fan-out.
//                     heads are the host's after its last durable commit.
//                  { t: "refused", doc, r?, code, message, fatal }
//                  { t: "eph",   doc, e, sender }  sender is stamped by the host
//                  { t: "state", doc, r?, seq?, values?, sets?, deletes?, error? }
//                     snapshot (`values`), delta/ack (`sets`/`deletes`), or non-fatal `error`
//
// Documents are named by their canonical hex tree id: 64 hex digits, or 32 for a
// short (16-byte) Automerge document id. The host answers a frame
// only after any change it carried is durable, so a reply is the ack.

export type FrameEndpoint = {
  kind: string;
  id: string;
};

export type EphemeralEnvelope = {
  messageId: string;
  origin: FrameEndpoint;
  payload: Uint8Array;
};

export type SyncWireFrame = {
  t: "sync";
  doc: string;
  m: Uint8Array | null;
  r?: number | undefined;
  heads?: string[] | undefined;
  has?: boolean | undefined;
};

export type EphemeralWireFrame = {
  t: "eph";
  doc: string;
  e: EphemeralEnvelope;
  sender?: FrameEndpoint | undefined;
};

export type RefusedWireFrame = {
  t: "refused";
  doc: string;
  r?: number | undefined;
  code: string;
  message: string;
  fatal: boolean;
};

export type StateWireOp = {
  view_id?: string | undefined;
  channel?: string | undefined;
  model_id?: string | undefined;
  patch?: Record<string, unknown> | undefined;
  value?: unknown;
  reset?: string[] | boolean | undefined;
  state_since?: Record<string, number> | undefined;
  view_revision?: string | undefined;
};

export type StateWireError = {
  code: string;
  message: string;
};

export type StateWireFrame = {
  t: "state";
  doc: string;
  r?: number | undefined;
  op?: StateWireOp | undefined;
  seq?: number | undefined;
  values?: Record<string, string> | undefined;
  sets?: Record<string, string> | undefined;
  deletes?: string[] | undefined;
  error?: StateWireError | undefined;
};

export type WireFrame = SyncWireFrame | EphemeralWireFrame | RefusedWireFrame | StateWireFrame;

export type CloseDetail = {
  code?: number | undefined;
  reason?: string | undefined;
  peer?: boolean | undefined;
};

export type WireRejectionReason = "unsupported_frame" | "frame_too_large";

export type WireTransport = {
  readonly closed: boolean;
  send(frame: WireFrame): void;
  onMessage(handler: (frame: WireFrame) => void): void;
  onClose(handler: (detail?: CloseDetail) => void): void;
  close(code?: number, reason?: string): void;
};

/**
 * Minimal WebSocket surface accepted by `socketTransport` (browser, workerd, or celld).
 */
export type WireSocket = {
  binaryType: string;
  readyState?: number;
  send(data: Uint8Array<ArrayBuffer> | ArrayBuffer): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: "message", listener: (event: { data: unknown }) => void): void;
  addEventListener(
    type: "close",
    listener: (event: { code?: number; reason?: string }) => void,
  ): void;
  addEventListener(type: "error", listener: (event: unknown) => void): void;
};

/**
 * Minimal send/close socket surface for Cloudflare/celld hibernatable WebSockets.
 */
export type HibernatingSocket = {
  send(data: Uint8Array | ArrayBuffer): void;
  close(code?: number, reason?: string): void;
};

export type TransportOptions = {
  maxFrameBytes?: number;
  onRejected?: (reason: WireRejectionReason) => void;
};

export type HibernatingTransportController = {
  transport: WireTransport;
  deliverMessage(data: unknown): WireFrame | undefined;
  deliverClose(code?: number, reason?: string): void;
  deliverError(): void;
};

export type FramePipeStats = {
  aToB: number;
  bToA: number;
  framesAToB: number;
  framesBToA: number;
};

export type FramePipeEnd = WireTransport & {
  peer: FramePipeEnd | null;
  closed: boolean;
  closing: boolean;
  closeCode?: number;
  closeReason?: string;
  messages: Set<(frame: WireFrame) => void>;
  closes: Set<(detail?: CloseDetail) => void>;
};

export const MAX_FRAME_BYTES = 32 * 1024 * 1024;
const DOC = /^(?:[0-9a-f]{32}|[0-9a-f]{64})$/;

export const encodeFrame = (frame: WireFrame | Record<string, unknown>): Uint8Array<ArrayBuffer> =>
  cbor.encode(frame);

const bytes = (value: unknown): Uint8Array | null =>
  value instanceof Uint8Array
    ? new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
    : null;

/**
 * Decode and check a frame. Returns null for anything malformed.
 */
export function decodeFrame(data: Uint8Array): WireFrame | null {
  let raw: unknown;
  try {
    raw = cbor.decode(data);
  } catch {
    return null;
  }
  if (!raw || typeof raw !== "object") return null;
  const frame = raw as Record<string, unknown>;
  if (typeof frame["doc"] !== "string" || !DOC.test(frame["doc"])) return null;
  if (
    frame["r"] !== undefined &&
    (typeof frame["r"] !== "number" || !Number.isSafeInteger(frame["r"]))
  )
    return null;
  const r = frame["r"];
  if (frame["t"] === "sync") {
    const m = frame["m"] === null || frame["m"] === undefined ? null : bytes(frame["m"]);
    if (frame["m"] && !m) return null;
    const heads = Array.isArray(frame["heads"])
      ? frame["heads"].filter((h): h is string => typeof h === "string")
      : undefined;
    return {
      t: "sync",
      doc: frame["doc"],
      m,
      r,
      heads,
      has: frame["has"] as boolean | undefined,
    };
  }
  if (frame["t"] === "eph") {
    const e =
      frame["e"] && typeof frame["e"] === "object" ? (frame["e"] as Record<string, unknown>) : null;
    const payload = bytes(e?.["payload"]);
    const rawOrigin =
      e?.["origin"] && typeof e["origin"] === "object"
        ? (e["origin"] as Record<string, unknown>)
        : null;
    if (!payload || typeof e?.["messageId"] !== "string" || typeof rawOrigin?.["id"] !== "string")
      return null;
    const origin = { kind: String(rawOrigin["kind"] ?? ""), id: rawOrigin["id"] };
    const rawSender =
      frame["sender"] && typeof frame["sender"] === "object"
        ? (frame["sender"] as Record<string, unknown>)
        : null;
    const sender =
      rawSender && typeof rawSender["id"] === "string"
        ? { kind: String(rawSender["kind"] ?? ""), id: rawSender["id"] }
        : undefined;
    return {
      t: "eph",
      doc: frame["doc"],
      e: { messageId: e["messageId"], origin, payload },
      sender,
    };
  }
  if (frame["t"] === "refused") {
    return {
      t: "refused",
      doc: frame["doc"],
      r,
      code: String(frame["code"] ?? ""),
      message: String(frame["message"] ?? ""),
      fatal: frame["fatal"] === true,
    };
  }
  if (frame["t"] === "state") {
    return decodeStateFrame(frame, frame["doc"], r);
  }
  return null;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function stringMap(value: unknown): Record<string, string> | null {
  if (!isPlainRecord(value)) return null;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(value)) {
    if (typeof v !== "string") return null;
    out[k] = v;
  }
  return out;
}

function decodeStateOp(raw: unknown): StateWireOp | null {
  if (!isPlainRecord(raw)) return null;
  const op: StateWireOp = {};
  if (raw["view_id"] !== undefined) {
    if (typeof raw["view_id"] !== "string") return null;
    op.view_id = raw["view_id"];
  }
  if (raw["channel"] !== undefined) {
    if (typeof raw["channel"] !== "string") return null;
    op.channel = raw["channel"];
  }
  if (raw["model_id"] !== undefined) {
    if (typeof raw["model_id"] !== "string") return null;
    op.model_id = raw["model_id"];
  }
  if (raw["view_revision"] !== undefined) {
    if (typeof raw["view_revision"] !== "string") return null;
    op.view_revision = raw["view_revision"];
  }
  if (raw["state_since"] !== undefined) {
    if (!isPlainRecord(raw["state_since"])) return null;
    const since: Record<string, number> = {};
    for (const [k, v] of Object.entries(raw["state_since"])) {
      if (typeof v !== "number" || !Number.isSafeInteger(v) || v < 1) return null;
      since[k] = v;
    }
    op.state_since = since;
  }
  if (raw["patch"] !== undefined) {
    if (!isPlainRecord(raw["patch"])) return null;
    op.patch = raw["patch"];
  }
  if (Object.hasOwn(raw, "value")) {
    op.value = raw["value"];
  }
  if (raw["reset"] !== undefined) {
    if (typeof raw["reset"] === "boolean") {
      op.reset = raw["reset"];
    } else if (
      Array.isArray(raw["reset"]) &&
      raw["reset"].every((k): k is string => typeof k === "string")
    ) {
      op.reset = raw["reset"];
    } else {
      return null;
    }
  }
  return op;
}

function decodeStateFrame(
  frame: Record<string, unknown>,
  doc: string,
  r: number | undefined,
): StateWireFrame | null {
  const out: StateWireFrame = { t: "state", doc };
  if (r !== undefined) out.r = r;
  if (frame["op"] !== undefined) {
    const op = decodeStateOp(frame["op"]);
    if (!op) return null;
    out.op = op;
  }
  if (frame["seq"] !== undefined) {
    if (typeof frame["seq"] !== "number" || !Number.isSafeInteger(frame["seq"]) || frame["seq"] < 0)
      return null;
    out.seq = frame["seq"];
  }
  if (frame["values"] !== undefined) {
    const values = stringMap(frame["values"]);
    if (!values) return null;
    out.values = values;
  }
  if (frame["sets"] !== undefined) {
    const sets = stringMap(frame["sets"]);
    if (!sets) return null;
    out.sets = sets;
  }
  if (frame["deletes"] !== undefined) {
    if (
      !Array.isArray(frame["deletes"]) ||
      !frame["deletes"].every((k): k is string => typeof k === "string")
    )
      return null;
    out.deletes = frame["deletes"];
  }
  if (frame["error"] !== undefined) {
    const err = frame["error"];
    if (
      !isPlainRecord(err) ||
      typeof err["code"] !== "string" ||
      typeof err["message"] !== "string"
    )
      return null;
    out.error = { code: err["code"], message: err["message"] };
  }
  return out;
}

/**
 * Frame transport over a WebSocket (browser, workerd or celld). Malformed or
 * oversized input closes the socket with 4400 `request_rejected`.
 */
export function socketTransport(
  socket: WireSocket,
  { maxFrameBytes = MAX_FRAME_BYTES, onRejected = () => {} }: TransportOptions = {},
): WireTransport {
  const messages: Set<(frame: WireFrame) => void> = new Set();

  const closes: Set<(detail?: CloseDetail) => void> = new Set();
  let closed = false;

  let pendingClose: CloseDetail | null = null;

  let closeDetail: CloseDetail = {};
  socket.binaryType = "arraybuffer";

  const finish = (detail: CloseDetail = {}) => {
    if (closed) return;
    closed = true;
    closeDetail = detail;
    for (const h of closes) h(detail);
  };

  const transport: WireTransport = {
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

/** Codes an endpoint reports but may never send in a Close frame (RFC 6455, 7.4). */
const UNSENDABLE_CLOSE_CODES: ReadonlySet<number> = new Set([1004, 1005, 1006, 1015]);

/**
 * Answer the peer's Close frame on a hibernatable socket. Cloudflare and
 * workerd leave this reply to the application: without it the peer's socket
 * stays in CLOSING and never fires `close`. The reply repeats the peer's code
 * when that code may be sent. A 1006 means no Close frame arrived, so there is
 * nothing to answer. Answering a close this side started does nothing.
 */
export function answerPeerClose(socket: HibernatingSocket, code: number, reason: string): void {
  if (code === 1006) return;
  try {
    if (code >= 1000 && code < 5000 && !UNSENDABLE_CLOSE_CODES.has(code))
      socket.close(code, reason);
    else socket.close();
  } catch {
    /* Already closed. */
  }
}

/**
 * SyncHost transport for a Cloudflare/celld hibernatable WebSocket accepted
 * via `ctx.acceptWebSocket(socket)`. Events arrive through Durable Object
 * methods (`webSocketMessage`, `webSocketClose`, `webSocketError`) and are
 * forwarded via the returned controller. `deliverMessage` returns the frame
 * it handed to the transport's handlers, or undefined for a closed socket
 * or a frame it refused.
 */
export function hibernatingSocketTransport(
  socket: HibernatingSocket,
  { maxFrameBytes = MAX_FRAME_BYTES, onRejected = () => {} }: TransportOptions = {},
): HibernatingTransportController {
  const messages: Set<(frame: WireFrame) => void> = new Set();

  const closes: Set<(detail?: CloseDetail) => void> = new Set();
  let closed = false;

  let pendingClose: CloseDetail | null = null;

  let closeDetail: CloseDetail = {};

  const finish = (detail: CloseDetail = {}) => {
    if (closed) return;
    closed = true;
    closeDetail = detail;
    for (const h of closes) h(detail);
  };

  const transport: WireTransport = {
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
 */
export function framePipe(): { client: FramePipeEnd; host: FramePipeEnd; stats: FramePipeStats } {
  const stats: FramePipeStats = { aToB: 0, bToA: 0, framesAToB: 0, framesBToA: 0 };

  const end = (bytesKey: "aToB" | "bToA", framesKey: "framesAToB" | "framesBToA"): FramePipeEnd => {
    const self: FramePipeEnd = {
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
