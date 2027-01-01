// Agent presence: where an API agent last wrote or is reading. It is derived
// from tool calls the host already authorized, held in memory, and broadcast as
// part of page-activity. It is never stored in the document or a receipt.
import * as A from "@automerge/automerge/slim";
import { textPath } from "./richtext-format.ts";
import { textSegments } from "./replace-match.ts";
import { literalMatches } from "./search-fold.ts";
import { addressIndex, nodeAt, resolveAddress } from "./addresses.ts";

export type PageDoc = import("../types/pages.d.ts").PageDoc;
export type AgentPresenceDoc = A.Doc<PageDoc> | PageDoc;
export type AgentPresenceState = "reading" | "active" | "idle";
export type AgentPresenceTarget =
  // A write with no text range to show. `at` is a cursor on the place it
  // wrote, absent when the write left the block empty.
  | { kind: "block"; block_id: string; at?: A.Cursor }
  | { kind: "text" | "hit" | "passage"; block_id: string; start: A.Cursor; end: A.Cursor };
export type AgentPresenceRecord = {
  state: AgentPresenceState;
  seq: number;
  targets: AgentPresenceTarget[];
  since: number;
  lastCall: number;
};
export type AgentPresenceEvent =
  | { type: "read"; at: number; targets?: AgentPresenceTarget[] }
  | { type: "write"; at: number; targets?: AgentPresenceTarget[] }
  | { type: "tick"; at: number };
export type EditTraceEntry =
  // `at` is the block offset of the node the operation wrote, or of where
  // the nodes it deleted stood.
  | { type: "block"; block_id: string; at: number }
  | { type: "text"; block_id: string; start: number; end: number };

export const AGENT_PRESENCE = Object.freeze({
  // A targeted read shows for this long without another call.
  readingMs: 10_000,
  // A caret stays solid this long after the last write, then fades.
  activeMs: 15_000,
  // A faded caret disappears this long after the agent's last call.
  idleMs: 60_000,
  // Search reads with more hits than this say nothing about where it will write.
  maxHits: 3,
  maxTargets: 3,
  agents: 8,
  // The client chooses its MCP session id, so one account could mint caret
  // identities by varying it. Each account keeps at most this many per Page.
  sessionsPerPrincipal: 8,
});

/**
 * Lifetime states. Hidden is the absence of a record.
 */
export const STATES: readonly AgentPresenceState[] = Object.freeze(["reading", "active", "idle"]);

/**
 * The one transition function. Events:
 * - `{ type: "read", at, targets }` from a targeted read with at least one target
 * - `{ type: "write", at, targets }` from a committed write batch
 * - `{ type: "tick", at }` from the host, before it reads or publishes the roster
 * Returns the next record, or null for hidden. Records are plain data.
 */
export function transition(
  record: AgentPresenceRecord | null | undefined,
  event: AgentPresenceEvent,
): AgentPresenceRecord | null {
  const { at } = event;
  if (event.type === "read") {
    if (!event.targets?.length) return record ? transition(record, { type: "tick", at }) : null;
    return {
      state: "reading",
      seq: (record?.seq ?? 0) + 1,
      targets: event.targets,
      since: at,
      lastCall: at,
    };
  }
  if (event.type === "write") {
    if (!event.targets?.length) return record ? { ...record, lastCall: at } : null;
    return {
      state: "active",
      seq: (record?.seq ?? 0) + 1,
      targets: event.targets,
      since: at,
      lastCall: at,
    };
  }
  if (event.type === "tick") {
    if (!record) return null;
    if (record.state === "reading")
      return at >= record.since + AGENT_PRESENCE.readingMs ? null : record;
    if (at >= record.lastCall + AGENT_PRESENCE.idleMs) return null;
    if (record.state === "active" && at >= record.lastCall + AGENT_PRESENCE.activeMs)
      return { ...record, state: "idle" };
    return record;
  }
  throw Error(`Unknown agent presence event: ${(event as { type?: unknown }).type}`);
}

/**
 * When the record leaves the roster on its own.
 */
export function expiry(record: AgentPresenceRecord | null | undefined): number {
  if (!record) return Infinity;
  if (record.state === "reading") return record.since + AGENT_PRESENCE.readingMs;
  return record.lastCall + AGENT_PRESENCE.idleMs;
}

/**
 * When a caret fades: the active record becomes idle. A reading marker never
 * fades, and an idle record already has.
 */
export function idleAt(record: AgentPresenceRecord | null | undefined): number | null {
  if (!record || record.state === "reading") return null;
  return record.lastCall + AGENT_PRESENCE.activeMs;
}

/**
 * The state a published record shows at `at`, applying its own fade and
 * expiry. For readers that hold a snapshot and no host timer.
 */
export function stateAt(
  record: AgentPresenceRecord | null | undefined,
  at: number,
): AgentPresenceState | null {
  if (!record || at >= expiry(record)) return null;
  const fades = idleAt(record);
  return fades !== null && at >= fades ? "idle" : record.state;
}

// Same endpoint affinity a browser uses for its own selection.

function textTarget(
  doc: AgentPresenceDoc,
  kind: "text" | "hit" | "passage",
  id: string,
  start: number,
  end: number,
): Extract<AgentPresenceTarget, { start: A.Cursor }> {
  const path = textPath(id);
  return {
    kind,
    block_id: id,
    start: A.getCursor(doc, path, start, "after"),
    end: A.getCursor(doc, path, end, end === start ? "after" : "before"),
  };
}

/**
 * The caret for a committed batch, from the edit trace of its operations. The
 * last operation wins; the edit underline already shows the others. Run inside
 * the change, so cursors name the characters this batch wrote.
 */
export function writeTargets(
  doc: AgentPresenceDoc,
  trace: readonly EditTraceEntry[] | null | undefined,
): AgentPresenceTarget[] {
  const last = trace?.at(-1);
  if (!last || !Object.hasOwn(doc.blocks ?? {}, last.block_id)) return [];
  if (last.type === "block") {
    const length = doc.blocks[last.block_id].richText.length;
    if (!length) return [{ kind: "block", block_id: last.block_id }];
    const at = Math.max(0, Math.min(last.at, length - 1));
    return [
      {
        kind: "block",
        block_id: last.block_id,
        at: A.getCursor(doc, textPath(last.block_id), at),
      },
    ];
  }
  if (last.type !== "text") return [];
  return [textTarget(doc, "text", last.block_id, last.start, last.end)];
}

/**
 * The top-level node a block-kind target marks, as an agent reads it: the
 * node now holding the place the write named, or null when the block or the
 * place is gone. Browsers draw the same target as a dot on its block.
 */
export function markedNode(
  doc: AgentPresenceDoc,
  target: Extract<AgentPresenceTarget, { kind: "block" }>,
): string | null {
  if (!target.at || !Object.hasOwn(doc.blocks ?? {}, target.block_id)) return null;
  try {
    const offset = A.getCursorPosition(doc, textPath(target.block_id), target.at);
    return nodeAt(doc as PageDoc, target.block_id, offset)?.id ?? null;
  } catch {
    return null;
  }
}

/**
 * Reading targets for a successful read_page. Whole-page and outline reads
 * return none. A search with 1–3 literal hits returns each hit, only those in
 * its section when it names one; a section or
 * a node_ids selection returns the passages it returned. The read names
 * blocks and nodes by id; targets name blocks by key, as browsers do.
 */
export function readTargets(
  doc: AgentPresenceDoc,
  args: { include_content?: boolean; search?: unknown; section?: unknown; node_ids?: unknown } = {},
  body: {
    include_content?: boolean;
    blocks?: Array<{ position?: unknown; partial?: boolean; nodes?: unknown }>;
    nodes?: Array<{ node_id?: unknown }>;
  } = {},
): AgentPresenceTarget[] {
  if (!args || body?.include_content === false || args.include_content === false) return [];
  const index = addressIndex(doc);
  const byPosition = new Map<string, string>();
  for (const [key, block] of Object.entries(doc.blocks ?? {})) {
    if (block?.position !== undefined) byPosition.set(String(block.position), key);
  }

  const range = (address: unknown): ReturnType<typeof resolveAddress> | null => {
    try {
      return typeof address === "string" ? resolveAddress(index, address) : null;
    } catch {
      return null;
    }
  };
  const blockKeyOf = (block: {
    position?: unknown;
    partial?: boolean;
    nodes?: unknown;
  }): string | undefined => {
    if (Array.isArray(block?.nodes)) {
      for (const id of block.nodes) {
        const hit = range(id)?.key;
        if (typeof hit === "string") return hit;
      }
    }
    if (block?.position !== undefined) return byPosition.get(String(block.position));
    return undefined;
  };
  const blocks = (Array.isArray(body?.blocks) ? body.blocks : [])
    .map((block) => ({
      block,
      key: blockKeyOf(block),
    }))
    .filter(
      (
        item,
      ): item is {
        block: { position?: unknown; partial?: boolean; nodes?: unknown };
        key: string;
      } => item.key !== undefined,
    );
  if (Array.isArray(args.search) && args.search.length) {
    const projected = (Array.isArray(body?.nodes) ? body.nodes : []).map((node) =>
      range(node.node_id),
    );
    const ids = new Set(blocks.map(({ key }) => key));
    for (const node of projected) if (node?.kind === "node") ids.add(node.key);
    const terms = args.search.filter(
      (term): term is string => typeof term === "string" && term.length > 0,
    );

    // A block can hold hits outside the section, in nodes the read left out.
    const returned =
      args.section === undefined
        ? null
        : [
            ...projected,
            ...blocks.flatMap(({ block }) =>
              (Array.isArray(block.nodes) ? block.nodes : []).map(range),
            ),
          ];
    const inRead = (key: string, at: number) =>
      !returned ||
      returned.some(
        (node) => node?.kind === "node" && node.key === key && node.start <= at && at < node.end,
      );
    const hits: [string, number, number][] = [];
    for (const id of ids)
      for (const segment of textSegments(doc.blocks[id]))
        for (const [from, to] of literalMatches(segment.text, terms)) {
          if (!inRead(id, segment.offset + from)) continue;
          hits.push([id, segment.offset + from, segment.offset + to]);
          if (hits.length > AGENT_PRESENCE.maxHits) return [];
        }
    return hits.map(([id, start, end]) => textTarget(doc, "hit", id, start, end));
  }
  if (args.section === undefined && args.node_ids === undefined) return [];
  // Each passage: a whole block, the nodes of a partial one, or one node,
  // table row or list item.

  const passages: { key: string; start: number; end: number }[] = [
    ...blocks.map(({ block, key }) => {
      if (!block.partial) return { key, start: 0, end: doc.blocks[key].richText.length };
      const nodes = (Array.isArray(block.nodes) ? block.nodes : [])
        .map(range)
        .filter(
          (node) =>
            !!node &&
            typeof node === "object" &&
            (node as { kind?: unknown; key?: unknown }).kind === "node" &&
            (node as { kind?: unknown; key?: unknown }).key === key,
        ) as { kind: "node"; key: string; start: number; end: number }[];
      const last = nodes.at(-1);
      return nodes.length && last ? { key, start: nodes[0].start, end: last.end } : null;
    }),
    ...(Array.isArray(body?.nodes) ? body.nodes : []).map((node) => {
      const found = range(node?.node_id);
      return found?.kind === "node" || found?.kind === "table-row" || found?.kind === "list-item"
        ? (found as { key: string; start: number; end: number })
        : null;
    }),
  ].filter((entry): entry is { key: string; start: number; end: number } => Boolean(entry));

  const targets: AgentPresenceTarget[] = [];
  for (let i = 0; i < passages.length; i++) {
    if (targets.length >= AGENT_PRESENCE.maxTargets) break;
    const { key } = passages[i];
    let { start, end } = passages[i];
    // A section is contiguous. Group its projected nodes by block before
    // applying the same target limit as a block-based read.
    if (args.section !== undefined && !blocks.length) {
      while (passages[i + 1]?.key === key) end = passages[++i].end;
    }
    // A node starts on its native block marker, which an editor places at
    // the end of the previous paragraph. Start on the node's first character.
    while (start < end && doc.blocks[key].richText[start] === "\ufffc") start++;
    if (end > start) targets.push(textTarget(doc, "passage", key, start, end));
  }
  return targets;
}
