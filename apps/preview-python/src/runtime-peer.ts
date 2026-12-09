import {
  EMPTY,
  Subject,
  catchError,
  concatMap,
  defer,
  ignoreElements,
  lastValueFrom,
  type SchedulerLike,
} from "rxjs";
import { liveOutputBatches, type LiveBatchEvent } from "./live-output-stream.ts";

export interface PythonExecution {
  execution_id: string;
  cell_id: string;
  source: string;
}

export interface PythonExecutionResult {
  execution_count: number;
  success: boolean;
  outputs: Record<string, unknown>[];
}

export type PythonLiveEvent =
  | { type: "stream"; name: "stdout" | "stderr"; text: string }
  | { type: "clear"; wait: boolean }
  | { type: "boundary" }
  | { type: "live_stopped" };

export interface PythonRuntimePeerTarget {
  get_runtime_state(): unknown;
  set_execution_running(id: string): void;
  set_execution_count(id: string, count: number): void;
  set_execution_done(id: string, success: boolean): void;
  set_execution_cancelled(id: string): void;
  refresh_execution_queue(): void;
  set_kernel_error(details: string): void;
  clear_execution_outputs(id: string): boolean;
  update_display_data_json(displayId: string, data: string, metadata: string): number;
  append_output_json(id: string, manifest: string): unknown;
  replace_output_json(id: string, outputId: string, manifest: string): boolean;
}

export interface PythonRuntimePeerPool {
  execute(
    key: string,
    execution: PythonExecution,
    options?: { onLive?(event: PythonLiveEvent): void },
  ): Promise<PythonExecutionResult>;
  release(key: string): Promise<void>;
}

export interface PythonRuntimePeerOptions {
  peer: PythonRuntimePeerTarget;
  pool: PythonRuntimePeerPool;
  sessionKey: string;
  isCurrent(state: unknown): boolean;
  publish(): Promise<void>;
  /** Sync live output to peers without a storage checkpoint; enables live output. */
  publishLive?(): Promise<void>;
  prepareOutputs(outputs: Record<string, unknown>[]): Promise<Record<string, unknown>[]>;
  /** Clock for live output windows. */
  scheduler?: SchedulerLike;
  /** Consume only the active queue owned by the colocated room. */
  roomOwnedQueue?: boolean;
}

interface LiveRecord {
  name: "stdout" | "stderr";
  text: string;
  outputId: string | null;
}

interface LiveState {
  executionId: string;
  events: Subject<PythonLiveEvent>;
  record: LiveRecord | null;
  records: number;
  writes: number;
  clearBeforeNext: boolean;
  written: boolean;
  stopped: boolean;
  closed: boolean;
  completion?: Promise<void>;
}

interface QueuedExecutionRecord {
  status?: string;
  seq?: number;
  source?: string;
  cell_id?: string;
}

interface RuntimeStateShape {
  executions?: Record<string, QueuedExecutionRecord | undefined>;
  queue?: { queued?: { execution_id: string }[] };
}

/**
 * Execute only room-accepted entries from RuntimeStateDoc. The connection owns
 * the WASM handle and sync transport; the pool owns interpreter lifetime.
 * publish() must resolve after the room accepts the peer's pending changes.
 * prepareOutputs() uploads blobs and returns canonical output manifests without
 * mutating the peer. This keeps async output preparation behind session fencing.
 */
// Live output bounds. Each live record stays below the 1 KiB inline-content
// threshold so live updates never create blobs; records, document writes and
// buffered events are capped per execution (the batch still carries
// everything). Live changes reach peers at most every flush interval, through
// sync only, without a storage checkpoint.
const LIVE_RECORD_BYTES = 960;
const LIVE_MAX_RECORDS = 48;
const LIVE_MAX_WRITES = 400;
const utf8 = new TextEncoder();

function utf8Length(text: string): number {
  return utf8.encode(text).length;
}

/** Split `text` so the first part is at most `maxBytes` UTF-8 bytes. */
function splitUtf8(text: string, maxBytes: number): [string, string] {
  if (maxBytes <= 0) return ["", text];
  let bytes = 0;
  let index = 0;
  for (const char of text) {
    const size = utf8Length(char);
    if (bytes + size > maxBytes) break;
    bytes += size;
    index += char.length;
  }
  return [text.slice(0, index), text.slice(index)];
}

export class PythonRuntimePeer {
  #peer: PythonRuntimePeerTarget;
  #pool: PythonRuntimePeerPool;
  #key: string;
  #current: (state: unknown) => boolean;
  #publish: () => Promise<void>;
  #prepare: (outputs: Record<string, unknown>[]) => Promise<Record<string, unknown>[]>;
  #closed = false;
  #halted = false;
  #draining: Promise<void> | undefined;
  #publishLive: (() => Promise<void>) | undefined;
  #live: LiveState | undefined;
  #scheduler: SchedulerLike | undefined;
  #roomOwnedQueue: boolean;

  constructor({
    peer,
    pool,
    sessionKey,
    isCurrent,
    publish,
    publishLive,
    prepareOutputs,
    scheduler,
    roomOwnedQueue = false,
  }: PythonRuntimePeerOptions) {
    this.#peer = peer;
    this.#pool = pool;
    this.#key = sessionKey;
    this.#current = isCurrent;
    this.#publish = publish;
    this.#publishLive = publishLive;
    this.#prepare = prepareOutputs;
    this.#scheduler = scheduler;
    this.#roomOwnedQueue = roomOwnedQueue;
  }

  /**
   * Live stream text while a cell runs (advisory). Events only update an
   * in-memory buffer; the document is written on a timer, each live record at
   * most once per flush. Records stay below the inline-content threshold (no
   * blobs) and are bounded per execution. On success the validated batch
   * replaces every live record before the execution becomes terminal; if the
   * session fails mid-cell, the partial live output stays with the error.
   */
  #onLive(executionId: string, event: PythonLiveEvent): void {
    const live = this.#live;
    if (!live || live.executionId !== executionId || live.closed || live.stopped) return;
    live.events.next(event);
  }

  #startLive(executionId: string): void {
    const live: LiveState = {
      executionId,
      events: new Subject<PythonLiveEvent>(),
      record: null,
      records: 0,
      writes: 0,
      clearBeforeNext: false,
      written: false,
      stopped: false,
      closed: false,
    };
    live.completion = lastValueFrom(
      liveOutputBatches(live.events.asObservable(), { scheduler: this.#scheduler }).pipe(
        concatMap((batch) => {
          if (batch.stopped) {
            live.stopped = true;
            return EMPTY;
          }
          return defer(() => this.#flushLive(live, batch.events)).pipe(
            catchError(() => {
              // Live output is advisory; the final batch is still published.
              live.stopped = true;
              live.events.complete();
              return EMPTY;
            }),
          );
        }),
        ignoreElements(),
      ),
      { defaultValue: undefined },
    );
    this.#live = live;
  }

  #clearLive(live: LiveState): void {
    this.#peer.clear_execution_outputs(live.executionId);
    live.record = null;
    live.records = 0;
    live.clearBeforeNext = false;
    live.written = true;
    live.writes++;
  }

  async #flushLive(live: LiveState, pending: LiveBatchEvent[]): Promise<void> {
    if (live.closed || live.stopped || this.#closed || !pending.length) return;
    if (!this.#current(this.#peer.get_runtime_state())) {
      live.stopped = true;
      return;
    }
    const touched = new Set<LiveRecord>();
    for (const op of pending) {
      if (live.writes >= LIVE_MAX_WRITES) {
        live.stopped = true;
        break;
      }
      if (op.type === "boundary") {
        live.record = null;
        continue;
      }
      if (op.type === "clear") {
        if (op.wait) live.clearBeforeNext = true;
        else {
          touched.clear();
          this.#clearLive(live);
        }
        continue;
      }
      if (live.clearBeforeNext) {
        live.clearBeforeNext = false;
        touched.clear();
        this.#clearLive(live);
      }
      let text = op.text;
      while (text && !live.stopped) {
        let record = live.record?.name === op.name ? live.record : null;
        const used = record ? utf8Length(record.text) : 0;
        if (!record || used >= LIVE_RECORD_BYTES) {
          if (live.records >= LIVE_MAX_RECORDS) {
            live.stopped = true;
            break;
          }
          record = { name: op.name, text: "", outputId: null };
          live.records++;
        }
        const [piece, rest] = splitUtf8(text, LIVE_RECORD_BYTES - utf8Length(record.text));
        if (!piece) {
          // The next character does not fit; start a new record.
          live.record = null;
          continue;
        }
        record.text += piece;
        text = rest;
        live.record = record;
        touched.add(record);
      }
    }
    for (const record of touched) {
      if (live.writes >= LIVE_MAX_WRITES) {
        live.stopped = true;
        break;
      }
      const [manifest] = await this.#prepare([
        { output_type: "stream", name: record.name, text: record.text },
      ]);
      if (live.closed || this.#closed || !this.#current(this.#peer.get_runtime_state())) return;
      if (record.outputId) {
        manifest.output_id = record.outputId;
        this.#peer.replace_output_json(live.executionId, record.outputId, JSON.stringify(manifest));
      } else {
        record.outputId = String(
          this.#peer.append_output_json(live.executionId, JSON.stringify(manifest)),
        );
      }
      live.written = true;
      live.writes++;
    }
    if (live.written && this.#publishLive) await this.#publishLive();
  }

  async #closeLive(): Promise<boolean> {
    const live = this.#live;
    if (!live) return false;
    live.closed = true;
    live.events.complete();
    // Completing the source releases its scheduler; concatMap still waits for
    // the active write before the authoritative batch can replace live output.
    await live.completion;
    this.#live = undefined;
    return live.written;
  }

  #assertCurrent(): void {
    if (this.#closed || !this.#current(this.#peer.get_runtime_state())) {
      throw new Error("Preview Python runtime peer session expired");
    }
  }

  drain(): Promise<void> {
    this.#draining ??= this.#drain()
      .catch((error) => {
        this.#halted = true;
        throw error;
      })
      .finally(() => {
        this.#draining = undefined;
      });
    return this.#draining;
  }

  #queuedEntries(rawState: unknown): [string, QueuedExecutionRecord][] {
    const state = rawState && typeof rawState === "object" ? (rawState as RuntimeStateShape) : {};
    // A room-owned queue is an active-session view. Historical queued records
    // alone are never instructions to this runtime, including after reconnect.
    const executions = state.executions ?? {};
    const entries: [string, QueuedExecutionRecord | undefined][] = this.#roomOwnedQueue
      ? (state.queue?.queued ?? []).map(({ execution_id: id }) => [id, executions[id]])
      : Object.entries(executions);
    return entries
      .filter((entry): entry is [string, QueuedExecutionRecord] => entry[1]?.status === "queued")
      .sort(
        ([idA, a], [idB, b]) => (a.seq ?? Infinity) - (b.seq ?? Infinity) || idA.localeCompare(idB),
      );
  }

  async #drain(): Promise<void> {
    while (!this.#closed && !this.#halted) {
      this.#assertCurrent();
      const entry = this.#queuedEntries(this.#peer.get_runtime_state())[0];
      if (!entry) return;
      const [executionId, accepted] = entry;
      if (
        typeof accepted.source !== "string" ||
        !accepted.cell_id ||
        !Number.isSafeInteger(accepted.seq)
      ) {
        throw new Error("Room execution lacks synced-cell provenance");
      }
      // Publish running before invoking Python. A reconnect must not rerun
      // entries that may already have produced side effects.
      this.#peer.set_execution_running(executionId);
      this.#peer.refresh_execution_queue();
      await this.#publish();
      this.#assertCurrent();
      let result: PythonExecutionResult;
      if (this.#publishLive) this.#startLive(executionId);
      try {
        result = await this.#pool.execute(
          this.#key,
          {
            execution_id: executionId,
            cell_id: accepted.cell_id,
            source: accepted.source,
          },
          this.#publishLive ? { onLive: (event) => this.#onLive(executionId, event) } : undefined,
        );
      } catch (error) {
        await this.#closeLive();
        this.#assertCurrent();
        this.#peer.append_output_json(
          executionId,
          JSON.stringify({
            output_type: "error",
            output_id: crypto.randomUUID(),
            ename: "RuntimeError",
            evalue: String(error),
            traceback: { inline: "[]" },
          }),
        );
        this.#peer.set_execution_done(executionId, false);
        this.#peer.refresh_execution_queue();
        this.#peer.set_kernel_error("Python session ended; restart to continue");
        await this.#publish();
        throw error;
      }
      const wroteLive = await this.#closeLive();
      this.#assertCurrent();
      const manifests = await this.#prepare(result.outputs);
      this.#assertCurrent();
      // The batch is authoritative: drop live records, then write it in order.
      if (wroteLive) this.#peer.clear_execution_outputs(executionId);
      this.#peer.set_execution_count(executionId, result.execution_count);
      let clearBeforeNextOutput = false;
      for (const manifest of manifests) {
        if (manifest.output_type === "clear_output") {
          if (manifest.wait) clearBeforeNextOutput = true;
          else {
            this.#peer.clear_execution_outputs(executionId);
            clearBeforeNextOutput = false;
          }
          continue;
        }
        if (clearBeforeNextOutput) {
          this.#peer.clear_execution_outputs(executionId);
          clearBeforeNextOutput = false;
        }
        if (manifest.output_type === "update_display_data") {
          const transient =
            manifest.transient && typeof manifest.transient === "object"
              ? (manifest.transient as { display_id: string })
              : { display_id: "" };
          this.#peer.update_display_data_json(
            transient.display_id,
            JSON.stringify(manifest.data),
            JSON.stringify(manifest.metadata),
          );
        } else this.#peer.append_output_json(executionId, JSON.stringify(manifest));
      }
      this.#peer.set_execution_done(executionId, result.success);
      this.#peer.refresh_execution_queue();
      await this.#publish();
      // Abort already queued work after a Python error, but keep the interpreter
      // usable for a later explicit execution. Never replay the failed request.
      if (!result.success) {
        this.#assertCurrent();
        for (const [queuedId] of this.#queuedEntries(this.#peer.get_runtime_state())) {
          this.#peer.set_execution_cancelled(queuedId);
        }
        this.#peer.refresh_execution_queue();
        await this.#publish();
        return;
      }
    }
  }

  async close({ preserveSession = false }: { preserveSession?: boolean } = {}): Promise<void> {
    this.#closed = true;
    await this.#closeLive();
    if (!preserveSession) await this.#pool.release(this.#key);
  }
}
