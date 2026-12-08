// Who wrote each pending observation of the active_nodes hint, read from the
// live document's change history at read time. Positions come from
// worker/active-marks.ts; this module answers which writer kinds those
// positions belong to.
import * as A from "@automerge/automerge";
import type { NodeIdEntry } from "../model/node-ids.ts";
import { textPath } from "../model/richtext-format.ts";
import type { PageDoc } from "../types/pages.d.ts";

export type AuthorKind = "human" | "agent";
/** A writer: a kind, or null for host maintenance. */
type Writer = AuthorKind | null;
type DecodedOp = A.DecodedChange["ops"][number] & { elemId?: string; insert?: boolean };

type Change = A.ChangeMetadata;

/** A browser change is human. A change under the host's actor prefix is a
 * tool's when it names an author, and host maintenance (no kind) when it
 * does not. The host refuses its prefix on browser sync connections. */
export const kindOf = (change: Change, hostPrefix: string): Writer =>
  change.actor.startsWith(hostPrefix) ? (change.author ? "agent" : null) : "human";

type Since = { changes: Map<string, Change>; order: Map<string, number> };

/** Every change after `heads`, keyed by hash: its metadata only, which
 * names the writer and the dependencies without decoding ops. */
function changesSince(doc: A.Doc<unknown>, heads: string[]): Since {
  const changes = new Map<string, Change>();
  const order = new Map<string, number>();
  for (const change of A.getChangesMetaSince(doc, heads)) {
    order.set(change.hash, order.size);
    changes.set(change.hash, change);
  }
  return { changes, order };
}

/** Whether the document holds every change in `heads`, given `since`, the
 * changes after them, and `tip`, the document's heads. A head it holds is
 * a tip, or a dependency of a change after it: heads are never ancestors of
 * one another. A change it lacks has no dependents, since the document
 * never applies a change before its dependencies. */
function holdsBase(since: Since, tip: Set<string>, heads: string[]) {
  const needed = new Set(heads.filter((head) => !tip.has(head)));
  for (const change of since.changes.values()) {
    for (const dep of change.deps) needed.delete(dep);
    if (!needed.size) break;
  }
  return needed.size === 0;
}

/** Add to `into` the changes of `since` that `from` reaches, stopping at
 * those already in `into` or in `stop`. */
function reach(since: Since, from: string[], into: Set<string>, stop: Set<string> = into) {
  const queue = [...from];
  while (queue.length) {
    const hash = queue.pop()!;
    const change = since.changes.get(hash);
    if (!change || into.has(hash) || stop.has(hash)) continue;
    into.add(hash);
    queue.push(...change.deps);
  }
}

type Window = { heads: string[]; beforeHeads: string[] };

/**
 * The changes each observation committed: those its `heads` reach and its
 * `beforeHeads` do not, in history order. Observations are in commit order
 * on the host's one document, so each one's `beforeHeads` reach every
 * earlier observation. The changes reached from `beforeHeads` therefore
 * grow as one set across the window, and each change is walked once:
 * nothing here is quadratic in the number of observations.
 */
function ownChanges(since: Since, windows: readonly Window[]): Change[][] {
  const before = new Set<string>();
  return windows.map(({ heads, beforeHeads }) => {
    reach(since, beforeHeads, before);
    const own = new Set<string>();
    reach(since, heads, own, before);
    return [...own]
      .sort((a, b) => since.order.get(a)! - since.order.get(b)!)
      .map((hash) => since.changes.get(hash)!);
  });
}

/** The changes one observation committed. `A.getChangesMetaSince` answers
 * up to the document's live tip, on a view too, so the walk back from
 * `heads` leaves out changes committed after the observation. */
export function observedChanges(doc: A.Doc<unknown>, beforeHeads: string[], heads: string[]) {
  return ownChanges(changesSince(doc, beforeHeads), [{ heads, beforeHeads }])[0];
}

export type Writers = {
  /** The kinds with a change in the observation. */
  kinds: AuthorKind[];
  /** The kinds to credit with node `index` of `block`. */
  credit(block: string, index: number): readonly AuthorKind[];
};

/** Ops one read may place, across its mixed observations: one cursor
 * lookup each. Past it, an observation credits every node to all its
 * kinds, unplaced. */
const PLACED_OPS = 4096;
/** Ops one read may decode to place any: every change since the window
 * opened, single-writer ones included. */
const DECODED_OPS = 65_536;

/**
 * Who wrote each observation, or null for one whose heads are not in `doc`.
 * One `A.getChangesMetaSince` from the oldest observation's `beforeHeads`,
 * on the live document, and one `A.getChangesSince` to decode ops when an
 * observation holds several writers. `nodesOf` answers a block's live
 * nodes, or null.
 *
 * An observation by one writer credits it with everything. One that holds
 * several (a repaired commit publishing a browser's and a tool's changes
 * together) credits each node to the writers whose changes land in it on
 * the live document. A writer with an op that can't be placed (a deletion,
 * an op on a marker written before the window or on an element deleted
 * since) is credited with every node the observation edited, and a node no
 * op was placed in goes to those writers alone: never fewer writers than
 * edited a node. Past the PLACED_OPS and DECODED_OPS budgets an observation
 * credits every node to all its kinds.
 */
export function writersOf(
  doc: A.Doc<PageDoc>,
  observations: readonly (Window & { prefix: string })[],
  nodesOf: (block: string) => NodeIdEntry[] | null,
): (Writers | null)[] {
  // The oldest observation whose `beforeHeads` the document holds opens the
  // window. Every later head is then a change after it, or one of its own.
  // Presence comes from the metadata: A.hasHeads costs about 100 ms on a
  // Page of ten thousand paragraphs.
  const tip = new Set(A.getHeads(doc));
  let first = 0;
  let since: Since | undefined;
  for (; first < observations.length; first++) {
    since = changesSince(doc, observations[first].beforeHeads);
    if (holdsBase(since, tip, observations[first].beforeHeads)) break;
  }
  if (!since || first === observations.length) return observations.map(() => null);
  const base = observations[first].beforeHeads;
  const window = since;
  const held = (heads: string[]) =>
    heads.every((head) => window.changes.has(head) || base.includes(head));
  const present = observations.map(
    ({ heads, beforeHeads }, i) => i >= first && held(heads) && held(beforeHeads),
  );
  const changes = ownChanges(
    window,
    observations.filter((_, i) => present[i]),
  );
  const places = new Places(doc, base, nodesOf);
  const opsOf = (list: Iterable<Change>) => {
    let total = 0;
    for (const change of list) total += change.maxOp - change.startOp + 1;
    return total;
  };
  const decodable = opsOf(window.changes.values()) <= DECODED_OPS;
  let placeable = PLACED_OPS;
  let next = 0;
  return observations.map((observation, i) => {
    if (!present[i]) return null;
    const own = changes[next++];
    const byWriter = Map.groupBy(own, (change) => kindOf(change, observation.prefix));
    const kinds = [...byWriter.keys()].filter((kind) => kind !== null);
    const ops = opsOf(own);
    if (byWriter.size < 2 || !decodable || ops > placeable) return { kinds, credit: () => kinds };
    placeable -= ops;
    const { placed, unplaced } = places.place(byWriter);
    const spread = kinds.filter((kind) => unplaced.has(kind));
    return {
      kinds,
      credit(block, index) {
        const writers = placed.get(block)?.get(index);
        // A node no op was placed in holds an unplaced op's edit.
        if (!writers) return unplaced.size ? spread : kinds;
        return kinds.filter((kind) => writers.has(kind) || unplaced.has(kind));
      },
    };
  });
}

/** Where ops landed in the live document, through the blocks' text objects
 * and the block markers created since the window opened, each looked up
 * once per read. */
class Places {
  readonly #doc: A.Doc<PageDoc>;
  readonly #base: string[];
  readonly #nodesOf: (block: string) => NodeIdEntry[] | null;
  #decoded?: Map<string, A.DecodedChange>;
  #texts?: Map<string, string>;
  #markers?: Map<string, { text: string; element: string }>;
  #deleted?: Set<string>;
  #plain?: Set<string>;

  constructor(
    doc: A.Doc<PageDoc>,
    base: string[],
    nodesOf: (block: string) => NodeIdEntry[] | null,
  ) {
    this.#doc = doc;
    this.#base = base;
    this.#nodesOf = nodesOf;
  }

  /** Every change since the window opened, ops decoded, by hash. */
  #changes() {
    this.#decoded ??= new Map(
      A.getChangesSince(this.#doc, this.#base).map((bytes) => {
        const change = A.decodeChange(bytes);
        return [change.hash, change] as const;
      }),
    );
    return this.#decoded;
  }

  /** Per block, per node index, the writers whose ops landed in it, and
   * the writers with an op that could not be placed. */
  place(byWriter: Map<Writer, Change[]>) {
    const placed = new Map<string, Map<number, Set<Writer>>>();
    const unplaced = new Set<Writer>();
    for (const [writer, metadata] of byWriter)
      for (const { hash } of metadata) {
        const change = this.#changes().get(hash);
        if (!change) {
          unplaced.add(writer);
          continue;
        }
        // Formatting spans open at this op, innermost last: an end closes
        // the span opened last.
        const markStarts: ({ block: string; at: number } | null)[] = [];
        for (const [index, op] of (change.ops as DecodedOp[]).entries()) {
          const at = this.#position(op, `${change.startOp + index}@${change.actor}`);
          if (op.action === "markBegin") markStarts.push(at ?? null);
          const start = op.action === "markEnd" ? (markStarts.pop() ?? null) : null;
          if (at === undefined) continue;
          if (!at) {
            unplaced.add(writer);
            continue;
          }
          const nodes = this.#nodesOf(at.block);
          if (!nodes) continue;
          const from = start?.block === at.block ? Math.min(start.at, at.at) : at.at;
          const byNode = placed.get(at.block) ?? new Map<number, Set<Writer>>();
          placed.set(at.block, byNode);
          for (const node of nodesAround(nodes, from, at.at)) {
            const writers = byNode.get(node) ?? new Set<Writer>();
            byNode.set(node, writers.add(writer));
          }
        }
      }
    return { placed, unplaced };
  }

  /** Where one op landed in a live block's text; null when it acted on
   * block text but can't be placed; undefined when it acted on no block
   * text: the root, the blocks map or a block's own map. An inserted
   * element is the op itself; a formatting boundary or an overwrite names
   * the element it acts on, and an op on a marker's fields lands on the
   * marker. A deleted character is not placed: it resolves to the gap where
   * it was, and a later deletion around that gap can move it into any node.
   * For the same reason an element inserted and then deleted is not placed.
   * An op on an object not made since the window opened, other than those
   * maps, is taken to be on a block marker made before it. */
  #position(op: DecodedOp, id: string): { block: string; at: number } | null | undefined {
    const texts = this.#textObjects();
    let block = texts.get(op.obj);
    let element: string | undefined;
    if (block !== undefined) element = op.insert && !op.action.startsWith("mark") ? id : op.elemId;
    else {
      if (this.#plainMaps().has(op.obj)) return undefined;
      const marker = this.#markerObjects().get(op.obj);
      block = marker && texts.get(marker.text);
      element = marker?.element;
    }
    if (block === undefined || !element) return null;
    // A deletion's own element is deleted, so it lands here too.
    if (this.#deletedElements().has(element)) return null;
    if (element === "_head") return { block, at: 0 };
    try {
      return { block, at: A.getCursorPosition(this.#doc, textPath(block), element) };
    } catch {
      return null;
    }
  }

  /** The objects that hold no block text: the root, the blocks map and
   * each block's own map. */
  #plainMaps() {
    if (this.#plain) return this.#plain;
    const blocks = this.#doc.blocks;
    this.#plain = new Set(["_root"]);
    const id = A.getObjectId(blocks);
    if (id) this.#plain.add(id);
    for (const key of Object.keys(blocks)) {
      const block = A.getObjectId(blocks[key]);
      if (block) this.#plain.add(block);
    }
    return this.#plain;
  }

  /** Live text object id → block key. */
  #textObjects() {
    this.#texts ??= new Map(
      Object.keys(this.#doc.blocks).flatMap((block) => {
        const id = A.getObjectId(this.#doc.blocks[block], "richText");
        return id ? [[id, block] as const] : [];
      }),
    );
    return this.#texts;
  }

  /** Elements deleted since the window opened. */
  #deletedElements() {
    this.#deleted ??= new Set(
      [...this.#changes().values()].flatMap((change) =>
        (change.ops as DecodedOp[]).flatMap((op) =>
          op.action === "del" && op.elemId ? [op.elemId] : [],
        ),
      ),
    );
    return this.#deleted;
  }

  /** Objects created inside a text object since the window opened (a block
   * marker and its fields) → the text and the marker's element. */
  #markerObjects() {
    if (this.#markers) return this.#markers;
    const markers = new Map<string, { text: string; element: string }>();
    const texts = this.#textObjects();
    for (const change of this.#changes().values())
      for (const [index, op] of (change.ops as DecodedOp[]).entries()) {
        if (!op.action.startsWith("make")) continue;
        const id = `${change.startOp + index}@${change.actor}`;
        if (texts.has(op.obj) && op.insert) markers.set(id, { text: op.obj, element: id });
        else if (markers.has(op.obj)) markers.set(id, markers.get(op.obj)!);
      }
    this.#markers = markers;
    return markers;
  }
}

/** The indexes of the nodes holding the characters on either side of the
 * gaps from `from` to `to`: a position names a gap, and a deleted element
 * resolves to one, which may be a boundary between two nodes. */
function nodesAround(nodes: readonly NodeIdEntry[], from: number, to: number): number[] {
  const first = Math.max(0, nodeAt(nodes, from - 1));
  const last = nodeAt(nodes, to);
  return Array.from({ length: Math.max(0, last - first + 1) }, (_, i) => first + i);
}

/** The index of the node holding character `at`, clamped to the block's
 * last node; -1 before the first character or in a block with no nodes. */
export function nodeAt(nodes: readonly NodeIdEntry[], at: number): number {
  if (at < 0 || !nodes.length) return -1;
  let low = 0;
  let high = nodes.length - 1;
  while (low < high) {
    const mid = (low + high) >> 1;
    if (nodes[mid].end > at) high = mid;
    else low = mid + 1;
  }
  return low;
}
