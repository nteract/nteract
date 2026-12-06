import type { TableFormat } from "./types.ts";

// The whole reads a module view's parent serves, by exposed file. Each file
// has one share per whole-read kind:
// - "bytes": the whole file, whose size counts toward the view's limit;
// - "parquet" and "csv": the file's ColumnSet read in that table format,
//   which counts toward no limit.
// A share is none (absent), "reading" or "delivered". The parent serves one
// whole read of each kind per file at a time and delivers each at most once,
// so the sizes of the "bytes" shares bound the bytes the frame holds whole
// for its live files. Each exposed file has its own id, so a late answer for
// a replaced file never touches its successor.
//
// State: a frozen object of file id → {bytes?: {phase, size}, parquet?:
// {phase}, csv?: {phase}}. Events:
// - {type: "reserve", file, kind, size, limit}: a whole read asks to start.
//   Refused while that share is reading or delivered, and for "bytes" when
//   the view's shares would pass `limit`; otherwise the share is reading.
// - {type: "delivered", file, kind}: a reading share is delivered.
// - {type: "failed", file, kind}: the read failed or was cancelled, queued or
//   in flight; a reading share goes back to none, so a retry may start.
// - {type: "replaced", file}: the file's name has a new file; its shares go.
// An event for a share in any other phase, or for an unknown file, changes
// nothing. Returns the next state and, for "reserve", null or why it is
// refused.

export type ReadKind = "bytes" | TableFormat;
export interface Share {
  readonly phase: "reading" | "delivered";
  readonly size: number;
}
export type Shares = Readonly<Record<string, Readonly<Partial<Record<ReadKind, Share>>>>>;
export interface ReserveEvent {
  type: "reserve";
  file: string;
  kind: ReadKind;
  size: number;
  limit: number;
}
export type ShareEvent =
  | ReserveEvent
  | { type: "failed" | "delivered"; file: string; kind: ReadKind }
  | { type: "replaced"; file: string };

export const NO_WHOLE_FILES: Shares = Object.freeze({});
export const WHOLE_READ_KINDS: readonly ReadKind[] = Object.freeze(["bytes", "parquet", "csv"]);

const MIB = 1024 * 1024;

function refusal(state: Shares, { file, kind, size, limit }: ReserveEvent): string | null {
  const share = state[file]?.[kind];
  const what = kind === "bytes" ? "This file is" : "This file's table is";
  if (share?.phase === "reading") return `${what} already being read.`;
  if (share?.phase === "delivered")
    return kind === "bytes"
      ? "This file was already read whole; its file object keeps it."
      : "This file's table was already read; its file object keeps it.";
  if (kind !== "bytes") return null;
  let total = size;
  for (const shares of Object.values(state)) total += shares.bytes?.size ?? 0;
  return total > limit ? `This view's files exceed ${limit / MIB} MiB read whole.` : null;
}

function withShare(state: Shares, file: string, kind: ReadKind, share: Share | null): Shares {
  const shares: Partial<Record<ReadKind, Share>> = { ...state[file] };
  if (share) shares[kind] = Object.freeze(share);
  else delete shares[kind];
  const next: Record<string, Readonly<Partial<Record<ReadKind, Share>>>> = { ...state };
  if (Object.keys(shares).length) next[file] = Object.freeze(shares);
  else delete next[file];
  return Object.freeze(next);
}

export function wholeFileTransition(
  state: Shares,
  event: ShareEvent,
): { state: Shares; refused: string | null } {
  const unchanged = { state, refused: null };
  if (event.type === "replaced") {
    if (!state[event.file]) return unchanged;
    const next: Record<string, Readonly<Partial<Record<ReadKind, Share>>>> = { ...state };
    delete next[event.file];
    return { state: Object.freeze(next), refused: null };
  }
  if (!WHOLE_READ_KINDS.includes(event.kind)) return unchanged;
  const share = state[event.file]?.[event.kind];
  switch (event.type) {
    case "reserve": {
      const refused = refusal(state, event);
      if (refused) return { state, refused };
      const size = event.kind === "bytes" ? event.size : 0;
      return {
        state: withShare(state, event.file, event.kind, { phase: "reading", size }),
        refused: null,
      };
    }
    case "delivered":
      if (share?.phase !== "reading") return unchanged;
      return {
        state: withShare(state, event.file, event.kind, { ...share, phase: "delivered" }),
        refused: null,
      };
    case "failed":
      if (share?.phase !== "reading") return unchanged;
      return { state: withShare(state, event.file, event.kind, null), refused: null };
    default:
      return unchanged;
  }
}

export interface FileShares {
  reserve(kind: ReadKind): string | null;
  delivered(kind: ReadKind): void;
  failed(kind: ReadKind): void;
}

export interface WholeFiles {
  readonly state: Shares;
  file(file: string, size: number): FileShares;
  replaced(file: string): void;
}

/**
 * The shares of one view's files (effects at the edge of
 * wholeFileTransition): `file(id, size)` gives the {reserve, delivered,
 * failed} callbacks for one exposed file, each taking a kind; `replaced(id)`
 * drops its shares.
 */
export function createWholeFiles(limit: number): WholeFiles {
  let state = NO_WHOLE_FILES;
  const apply = (event: ShareEvent): string | null => {
    const result = wholeFileTransition(state, event);
    state = result.state;
    return result.refused;
  };
  return {
    get state() {
      return state;
    },
    file: (file, size) => ({
      reserve: (kind) => apply({ type: "reserve", file, kind, size, limit }),
      delivered: (kind) => void apply({ type: "delivered", file, kind }),
      failed: (kind) => void apply({ type: "failed", file, kind }),
    }),
    replaced: (file) => void apply({ type: "replaced", file }),
  };
}
