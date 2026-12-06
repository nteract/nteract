export type CommentsNotebookRef =
  | { kind: "hosted_room"; room_locator: string }
  | { kind: "local_path"; canonical_path: string }
  | { kind: "local_room"; room_id: string };

/**
 * Existing Python environment bound to a new notebook room. `prefix` must be
 * an absolute Conda environment directory with Python and ipykernel. It
 * replaces only the prewarmed fallback: inline dependencies, PEP 723 blocks,
 * a captured environment, and a trusted project file still win. The daemon
 * borrows the prefix and never deletes it.
 */
export interface LocalEnvironmentOptions {
  prefix: string;
}

/** Daemon verdict on `localEnvironment`; a rejected prefix falls back to normal selection. */
export interface LocalEnvironmentStatus {
  status: "bound" | "rejected";
  /** Canonical prefix when bound; the requested prefix when rejected. */
  prefix: string;
  error?: string;
}

export interface RelayInfo {
  notebookId: string;
  cellCount?: number;
  needsTrustApproval?: boolean;
  ephemeral?: boolean;
  notebookPath?: string;
  runtime?: string;
  actorLabel?: string;
  connectionScope?: string;
  /** Optional daemon feature support; absent older bindings must fail closed. */
  localEnvironmentSelection?: boolean;
  installedKernelspecs?: boolean;
  /** Absent when no `localEnvironment` was requested or the daemon predates it. */
  localEnvironment?: LocalEnvironmentStatus;
  commentsDocId?: string;
  /** Keyed document kinds the daemon routes; pass as `keyed_doc_kinds` in the host ready payload. */
  keyedDocKinds: string[];
  commentsNotebookRef: CommentsNotebookRef | null;
  protocol: string;
  protocolVersion?: number;
  /** Exact notebook-handshake identity; never filled from a later pool query. */
  daemonVersion?: string;
  socketPath: string;
  blobPort?: number;
  isDevMode: boolean;
}

export type RelayFrame = Buffer | Uint8Array | DataView | ArrayBuffer;

export interface NativeRelayInfo extends Omit<RelayInfo, "commentsNotebookRef"> {
  commentsNotebookRefJson?: string | null;
}

export interface NativeFrameSubscription {
  dispose?(): void;
}

export interface NativeRelaySession {
  readonly notebookId: string;
  readonly info: NativeRelayInfo;
  readonly closed: boolean;
  send(frame: Buffer): Promise<void>;
  subscribeFrames(
    onFrame: (frame: Buffer) => void,
    onClose: () => void,
  ): NativeFrameSubscription | null;
  close(): void;
}

/**
 * Native, host-neutral byte pipe for one browser/WASM notebook peer.
 * Frames include the one-byte typed-frame discriminator and no length prefix.
 *
 * The native side owns the daemon connection and delivers ordered, lossless
 * typed frames. This wrapper only fans those frames out to host listeners and
 * normalizes ArrayBuffer views for N-API.
 */
export class RelaySession {
  private readonly _native: NativeRelaySession;
  private readonly _frameListeners = new Set<(frame: Buffer) => void>();
  private _pendingFrames: Buffer[] = [];
  private _drainingPending = false;
  private readonly _closeListeners = new Set<() => void>();
  private _closeEmitted = false;
  private _subscription: NativeFrameSubscription | null;

  constructor(nativeSession: NativeRelaySession) {
    this._native = nativeSession;
    this._subscription = nativeSession.subscribeFrames(
      (frame) => {
        if (this._frameListeners.size === 0 || this._drainingPending) {
          this._pendingFrames.push(frame);
          return;
        }
        for (const listener of Array.from(this._frameListeners)) listener(frame);
      },
      () => this._emitClose(),
    );
  }

  get notebookId(): string {
    return this._native.notebookId;
  }

  get info(): RelayInfo {
    return normalizeRelayInfo(this._native.info);
  }

  get closed(): boolean {
    return this._closeEmitted || this._native.closed;
  }

  send(frame: RelayFrame): Promise<void> {
    return this._native.send(toBuffer(frame));
  }

  onFrame(listener: (frame: Buffer) => void): () => void {
    if (typeof listener !== "function") throw new TypeError("frame listener must be a function");
    if (this.closed) throw new Error("Relay is closed");
    this._frameListeners.add(listener);
    this._drainingPending = true;
    try {
      while (this._pendingFrames.length > 0) {
        const pending = this._pendingFrames;
        this._pendingFrames = [];
        for (const frame of pending) listener(frame);
      }
    } finally {
      this._drainingPending = false;
    }
    return () => {
      this._frameListeners.delete(listener);
    };
  }

  onClose(listener: () => void): () => void {
    if (typeof listener !== "function") throw new TypeError("close listener must be a function");
    if (this.closed) {
      queueMicrotask(listener);
      return () => {};
    }
    this._closeListeners.add(listener);
    return () => {
      this._closeListeners.delete(listener);
    };
  }

  /** Terminal cancellation. Buffered frames not yet observed by a listener are discarded. */
  async close(): Promise<void> {
    if (this._native.closed) {
      this._emitClose();
      return;
    }
    this._native.close();
    this._emitClose();
  }

  private _emitClose(): void {
    if (this._closeEmitted) return;
    this._closeEmitted = true;
    this._frameListeners.clear();
    this._pendingFrames = [];
    this._drainingPending = false;
    for (const listener of Array.from(this._closeListeners)) listener();
    this._closeListeners.clear();
    this._subscription?.dispose?.();
    this._subscription = null;
  }
}

export function toBuffer(frame: RelayFrame): Buffer {
  if (Buffer.isBuffer(frame)) return frame;
  if (frame instanceof ArrayBuffer) return Buffer.from(frame);
  if (ArrayBuffer.isView(frame)) {
    return Buffer.from(frame.buffer, frame.byteOffset, frame.byteLength);
  }
  throw new TypeError("relay frame must be a Buffer, ArrayBuffer view, or ArrayBuffer");
}

export function normalizeRelayInfo(info: NativeRelayInfo): RelayInfo {
  const { commentsNotebookRefJson, ...rest } = info;
  let commentsNotebookRef: CommentsNotebookRef | null = null;
  if (commentsNotebookRefJson) {
    try {
      commentsNotebookRef = JSON.parse(commentsNotebookRefJson) as CommentsNotebookRef;
    } catch {
      // Treat malformed optional metadata as unavailable. Frame transport and
      // notebook synchronization do not depend on this presentation hint.
    }
  }
  return { ...rest, commentsNotebookRef };
}
