import * as A from "@automerge/automerge";
import { nodeIds, type NodeIdEntry } from "../model/node-ids.ts";
import type { PageDoc } from "../types/pages.d.ts";
import { EditMarks, type Mark } from "./active-marks.ts";
import { nodeAt, writersOf, type AuthorKind, type Writers } from "./active-writers.ts";

export const ACTIVE_NODE_WINDOW_MS = 30_000;
export const ACTIVE_NODE_LIMIT = 32;
const RETAINED_LIMIT = 128;
/** Characters of block text one read may resolve nodes in. */
const READ_UNITS = 1_000_000;
export type ActiveNodeSummary = {
  active_nodes?: { node_id: string; seconds_since_edit: number; author_kind: AuthorKind }[];
  active_nodes_truncated?: true;
};

export { activeNodesEnabled, fitActiveNodes } from "./active-nodes-fit.ts";
export { observedChanges } from "./active-writers.ts";
type RecentEdit = { block: string; node_id: string; at: number; author_kind: AuthorKind };
type Observation = {
  id: number;
  heads: string[];
  beforeHeads: string[];
  prefix: string;
  at: number;
};

/** The indexes of the nodes `mark` covers. A range covers the nodes holding
 * its characters. A gap belongs to the character before it: a deletion
 * that ends at a node boundary counts against the node before the boundary,
 * which is also where a deletion of that node's tail lands. A collapsed
 * range counts only inside a node: at a boundary its characters were a
 * whole node, now gone. */
function coveredNodes(mark: Mark, nodes: readonly NodeIdEntry[]): number[] {
  const gap = mark.start === mark.end;
  const first = nodeAt(nodes, gap ? mark.start - 1 : mark.start);
  if (first < 0 || (mark.collapsed && mark.start >= nodes[first].end)) return [];
  const last = gap ? first : nodeAt(nodes, mark.end - 1);
  return Array.from({ length: last - first + 1 }, (_, i) => first + i);
}

const sameHeads = (a: readonly string[], b: readonly string[]) =>
  a.length === b.length && a.every((head) => b.includes(head));

const newestOf = (marks: readonly Mark[]) =>
  marks.reduce((newest, mark) => Math.max(newest, mark.observation), -1);

/** Host-observed, ephemeral edit activity, independent of selection/presence.
 * No timer, storage writes, document retention or client-supplied clocks.
 * Human and agent timestamps coexist so a tool edit cannot hide a human edit.
 * The trusted host actor prefix is refused on browser sync connections.
 *
 * A commit leaves positions (worker/active-marks.ts); a read resolves them
 * to node ids and writers on the live document only, never on a historical
 * view: a view copies the document, and its cursor lookups grow with the
 * square of a block's size.
 *
 * Positions are right only if every commit that moves block text reaches
 * `changed`, in order, and the read's document is the one the last commit
 * left. So the host reports every commit, `passed` for one that writes no
 * block, and the heads chain is checked: a commit that does not start at
 * the last heads seen, or a read whose document is not at them, drops the
 * held positions and reports the hint incomplete.
 */
export class ActiveNodes {
  private edits = new Map<string, RecentEdit>();
  private pending: Observation[] = [];
  private marks = new EditMarks();
  private omittedAt = -Infinity;
  private nextObservation = 0;
  /** The heads the last commit reported left, or undefined before one. */
  private lastHeads?: string[];

  readonly now: () => number;

  constructor(now: () => number = Date.now) {
    this.now = now;
  }

  private omit(at: number) {
    this.omittedAt = Math.max(this.omittedAt, at);
  }

  /** Drop pending observations `keep` refuses, with their marks. */
  private dropPending(keep: (observation: Observation) => boolean) {
    if (this.pending.every(keep)) return;
    const dropped = new Set(this.pending.filter((event) => !keep(event)).map(({ id }) => id));
    this.pending = this.pending.filter(keep);
    this.marks.forget((id) => !dropped.has(id));
  }

  /** Drop every held position and pending commit, and flag the window. */
  private lose(now: number) {
    this.marks.take();
    this.pending = [];
    this.omit(now);
  }

  /** Follow the heads chain to a commit from `beforeHeads` to `heads`. */
  private follow(heads: string[], beforeHeads: string[], now: number) {
    if (this.lastHeads && !sameHeads(beforeHeads, this.lastHeads)) this.lose(now);
    this.lastHeads = heads;
  }

  /** Record a commit that writes no block: its heads only. `blocks` says
   * it did write one, unrecorded, so the held positions are dropped. */
  passed(heads: string[], beforeHeads: string[], blocks = false) {
    const now = this.now();
    this.follow(heads, beforeHeads, now);
    if (blocks) this.lose(now);
  }

  private expire(now: number) {
    this.dropPending((event) => now - event.at < ACTIVE_NODE_WINDOW_MS);
    for (const [key, edit] of this.edits)
      if (now - edit.at >= ACTIVE_NODE_WINDOW_MS) this.edits.delete(key);
  }

  /** Record one commit by its heads and patches. It takes no document:
   * borrowing the host's live root on every commit would keep each retired
   * root from being freed until the collector runs (sync/host.ts `#borrow`).
   * Its cost follows the patches and the marks held, never the document. */
  changed(heads: string[], beforeHeads: string[], patches: A.Patch[], hostPrefix: string) {
    const now = this.now();
    this.follow(heads, beforeHeads, now);
    try {
      this.expire(now);
      const id = this.nextObservation++;
      const { edited, dropped } = this.marks.record(patches, id);
      if (!edited) return;
      this.pending.push({ id, heads, beforeHeads, prefix: hostPrefix, at: now });
      if (dropped !== undefined)
        this.omit(this.pending.find((event) => event.id === dropped)?.at ?? now);
      if (this.pending.length > ACTIVE_NODE_LIMIT) {
        const oldest = this.pending[0];
        this.omit(oldest.at);
        this.dropPending((event) => event !== oldest);
      }
    } catch {
      // The listener's caller swallows a throw; positions half moved through
      // this commit name nothing.
      this.lose(now);
    }
  }

  read(doc: A.Doc<PageDoc>): ActiveNodeSummary {
    try {
      return this.resolve(doc);
    } catch {
      // Unexpected history/codec errors must not fail the content read or
      // advertise a complete empty window after draining pending observations.
      this.omit(this.now());
      return { active_nodes_truncated: true };
    }
  }

  /** A read's node lookup: `nodeIds` once per block, within READ_UNITS
   * characters of text. A block that is gone has no nodes. One that can't
   * be read, has no node ids or is past the budget answers null: its
   * activity is unknown, not absent. */
  private nodeLookup(doc: A.Doc<PageDoc>) {
    let units = 0;
    const cache = new Map<string, NodeIdEntry[] | null>();
    const look = (block: string) => {
      const cost = doc.blocks[block]?.richText?.length;
      if (cost === undefined) return [];
      // Automerge joins path segments with "/": such a key has no ids
      // (nativeNodes in model/read-changes.ts).
      if (block.includes("/")) return null;
      if (units + cost > READ_UNITS) return null;
      units += cost;
      try {
        return nodeIds(doc, block);
      } catch {
        return null;
      }
    };
    return (block: string) => {
      if (!cache.has(block)) cache.set(block, look(block));
      return cache.get(block)!;
    };
  }

  private resolve(doc: A.Doc<PageDoc>): ActiveNodeSummary {
    const now = this.now();
    this.expire(now);
    if (this.pending.length && !sameHeads(A.getHeads(doc), this.lastHeads ?? [])) this.lose(now);
    const pending = this.pending;
    // Newest block first: the read budget goes to the latest activity.
    const marks = [...this.marks.take()].sort(([, a], [, b]) => newestOf(b) - newestOf(a));
    this.pending = [];
    const nodesOf = this.nodeLookup(doc);
    for (const [block] of marks) nodesOf(block);
    const writers = new Map<number, Writers | null>();
    if (pending.length)
      writersOf(doc, pending, nodesOf).forEach((entry, i) => writers.set(pending[i].id, entry));
    const byId = new Map(pending.map((event) => [event.id, event]));
    for (const event of pending) if (!writers.get(event.id)) this.omit(event.at);

    for (const [block, blockMarks] of marks) {
      const nodes = nodesOf(block);
      if (!nodes) {
        for (const mark of blockMarks) this.omit(byId.get(mark.observation)?.at ?? now);
        continue;
      }
      for (const mark of blockMarks) {
        const event = byId.get(mark.observation);
        const writer = writers.get(mark.observation);
        if (!event || !writer) continue;
        for (const index of coveredNodes(mark, nodes))
          for (const kind of writer.credit(block, index))
            this.note(block, nodes[index].id, event.at, kind);
      }
    }
    if (this.edits.size > RETAINED_LIMIT) {
      const oldest = [...this.edits.entries()].sort((a, b) => a[1].at - b[1].at);
      for (const [key, edit] of oldest.slice(0, this.edits.size - RETAINED_LIMIT)) {
        this.edits.delete(key);
        this.omit(edit.at);
      }
    }

    // Later deletes may belong to an omitted observation. Never expose stale
    // ids: validate only blocks with retained activity against this read.
    const live = new Map<string, Set<string | null> | null>();
    for (const [key, edit] of this.edits) {
      if (!live.has(edit.block)) {
        const nodes = nodesOf(edit.block);
        if (!nodes) this.omit(edit.at);
        live.set(edit.block, nodes && new Set(nodes.map((node) => node.id)));
      }
      const ids = live.get(edit.block);
      if (ids && !ids.has(edit.node_id)) this.edits.delete(key);
    }
    const edits = [...this.edits.values()]
      .filter((edit) => live.get(edit.block)?.has(edit.node_id))
      .sort(
        (a, b) =>
          b.at - a.at ||
          a.node_id.localeCompare(b.node_id) ||
          a.author_kind.localeCompare(b.author_kind),
      );
    const truncated =
      edits.length > ACTIVE_NODE_LIMIT || now - this.omittedAt < ACTIVE_NODE_WINDOW_MS;
    if (!edits.length) return truncated ? { active_nodes_truncated: true } : {};
    return {
      active_nodes: edits.slice(0, ACTIVE_NODE_LIMIT).map((edit) => ({
        node_id: edit.node_id,
        seconds_since_edit: Math.max(0, Math.floor((now - edit.at) / 1000)),
        author_kind: edit.author_kind,
      })),
      ...(truncated && { active_nodes_truncated: true }),
    };
  }

  /** Keep the latest edit time of one writer kind on one node. A null id
   * (a paragraph of unmarked text) names no node. */
  private note(block: string, nodeId: string | null, at: number, kind: AuthorKind) {
    if (!nodeId) return;
    const key = `${kind}:${nodeId}`;
    if ((this.edits.get(key)?.at ?? -Infinity) > at) return;
    this.edits.set(key, { block, node_id: nodeId, at, author_kind: kind });
  }
}
