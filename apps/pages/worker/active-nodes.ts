import * as A from "@automerge/automerge";
import { nativeNodes } from "../model/read-changes.ts";
import type { PageDoc } from "../types/pages.d.ts";

export const ACTIVE_NODE_WINDOW_MS = 30_000;
export const ACTIVE_NODE_LIMIT = 32;
const RETAINED_LIMIT = 128;
const READ_UNITS = 1_000_000;
type AuthorKind = "human" | "agent";
export type ActiveNodeSummary = {
  active_nodes?: { node_id: string; seconds_since_edit: number; author_kind: AuthorKind }[];
  active_nodes_truncated?: true;
};

/** Advisory metadata must fit inside the existing envelope budget without
 * turning an otherwise successful content read into a refusal. */
export function fitActiveNodes(body: Record<string, unknown>, fits: (body: unknown) => boolean) {
  if (!Array.isArray(body.active_nodes)) return;
  const nodes = body.active_nodes.slice();
  body.active_nodes = nodes;
  while (nodes.length && !fits(body)) {
    nodes.pop();
    body.active_nodes_truncated = true;
  }
  if (!nodes.length) delete body.active_nodes;
}
type RecentEdit = { block: string; node_id: string; at: number; author_kind: AuthorKind };
type Observation = {
  heads: string[];
  beforeHeads: string[];
  blocks: Set<string>;
  prefix: string;
  at: number;
};
type ProjectNodes = (
  doc: A.Doc<PageDoc>,
  block: string,
  at: number,
) => ReturnType<typeof nativeNodes>;

const changedBlocks = (patches: A.Patch[]) =>
  new Set(
    patches.flatMap(({ path }) =>
      path[0] === "blocks" && typeof path[1] === "string" ? [path[1]] : [],
    ),
  );

/** The changes one observation committed: those after `beforeHeads` that
 * `heads` reaches. `A.getChangesSince` answers up to the document's live tip,
 * on a view too, so changes committed after the observation are left out
 * here by walking dependencies back from `heads`. */
function observedChanges(doc: A.Doc<PageDoc>, beforeHeads: string[], heads: string[]) {
  const since = new Map(
    A.getChangesSince(doc, beforeHeads).map((bytes) => {
      const change = A.decodeChange(bytes);
      return [change.hash, change] as const;
    }),
  );
  const observed = new Set<string>();
  const queue = [...heads];
  while (queue.length) {
    const change = since.get(queue.pop()!);
    if (!change || observed.has(change.hash)) continue;
    observed.add(change.hash);
    queue.push(...change.deps);
  }
  // Document order, as getChangesSince gave it.
  return [...since.values()].filter((change) => observed.has(change.hash));
}

/** Host-observed, ephemeral edit activity, independent of selection/presence.
 * No timer, storage writes, document retention or client-supplied clocks.
 * Human and agent timestamps coexist so a tool edit cannot hide a human edit.
 * The trusted host actor prefix is refused on browser sync connections.
 */
export class ActiveNodes {
  private edits = new Map<string, RecentEdit>();
  private pending: Observation[] = [];
  private omittedAt = -Infinity;

  readonly now: () => number;

  constructor(now: () => number = Date.now) {
    this.now = now;
  }

  private expire(now: number) {
    this.pending = this.pending.filter((event) => now - event.at < ACTIVE_NODE_WINDOW_MS);
    for (const [key, edit] of this.edits)
      if (now - edit.at >= ACTIVE_NODE_WINDOW_MS) this.edits.delete(key);
  }

  changed(doc: A.Doc<PageDoc>, beforeHeads: string[], patches: A.Patch[], hostPrefix: string) {
    const now = this.now();
    this.expire(now);
    const blocks = changedBlocks(patches);
    if (!blocks.size) return;
    // The typing path retains only revision handles and block keys. Wordgard
    // decoding happens on agent reads, never inside a browser sync commit.
    this.pending.push({ heads: A.getHeads(doc), beforeHeads, blocks, prefix: hostPrefix, at: now });
    while (this.pending.length > ACTIVE_NODE_LIMIT) this.omittedAt = this.pending.shift()!.at;
  }

  private project(doc: A.Doc<PageDoc>, event: Observation, projectNodes: ProjectNodes) {
    const { beforeHeads, blocks, prefix: hostPrefix, at: now } = event;
    const before = A.view(doc, beforeHeads);
    const changes = observedChanges(doc, beforeHeads, event.heads);
    const kindOf = (change: A.DecodedChange): AuthorKind | null =>
      change.actor.startsWith(hostPrefix) ? (change.author ? "agent" : null) : "human";
    const kinds = new Set(changes.map(kindOf));
    // A repaired commit may contain a long mixed-writer history. Its per-change
    // projections need their own bound, not just the net before/after sizes.
    if (kinds.size > 1 && changes.length > ACTIVE_NODE_LIMIT) {
      this.omittedAt = Math.max(this.omittedAt, now);
      return;
    }
    const record = (
      from: A.Doc<PageDoc>,
      to: A.Doc<PageDoc>,
      ids: Set<string>,
      kind: AuthorKind,
    ) => {
      for (const id of ids) {
        if (!to.blocks[id]) continue;
        const prior = projectNodes(from, id, now);
        const nodes = projectNodes(to, id, now);
        if (!prior || !nodes) continue;
        const previous = new Map(prior.map((node) => [node.key, node]));
        for (const node of nodes) {
          if (!node.node_id || previous.get(node.key)?.fingerprint === node.fingerprint) continue;
          const key = `${kind}:${node.node_id}`;
          if ((this.edits.get(key)?.at ?? -Infinity) > now) continue;
          this.edits.set(key, {
            block: id,
            node_id: node.node_id,
            at: now,
            author_kind: kind,
          });
        }
      }
    };
    if (kinds.size === 1) {
      const kind = kinds.values().next().value;
      if (kind) record(before, doc, blocks, kind);
    } else {
      // A repaired commit can publish several writers at once. Attribute each
      // change at its own dependencies, never to the request that retried it.
      for (const change of changes) {
        const kind = kindOf(change);
        if (!kind) continue;
        const from = A.view(doc, change.deps);
        const to = A.view(doc, [change.hash]);
        record(from, to, changedBlocks(A.diff(doc, change.deps, [change.hash])), kind);
      }
    }
    if (this.edits.size > RETAINED_LIMIT) {
      const oldest = [...this.edits.entries()].sort((a, b) => a[1].at - b[1].at);
      for (const [key, edit] of oldest.slice(0, this.edits.size - RETAINED_LIMIT)) {
        this.edits.delete(key);
        this.omittedAt = Math.max(this.omittedAt, edit.at);
      }
    }
  }

  read(doc: A.Doc<PageDoc>): ActiveNodeSummary {
    try {
      return this.projectRead(doc);
    } catch {
      // Unexpected history/codec errors must not fail the content read or
      // advertise a complete empty window after draining pending observations.
      this.omittedAt = this.now();
      return { active_nodes_truncated: true };
    }
  }

  private projectRead(doc: A.Doc<PageDoc>): ActiveNodeSummary {
    const now = this.now();
    this.expire(now);
    let units = 0;
    const projections = new Map<string, ReturnType<typeof nativeNodes>>();
    const projectNodes: ProjectNodes = (view, id, at) => {
      if (!view.blocks[id]) return [];
      const key = JSON.stringify([A.getHeads(view), id]);
      if (projections.has(key)) return projections.get(key)!;
      const cost = view.blocks[id].richText?.length ?? 0;
      if (units + cost > READ_UNITS) {
        this.omittedAt = Math.max(this.omittedAt, at);
        return null;
      }
      units += cost;
      let result: ReturnType<typeof nativeNodes>;
      try {
        result = nativeNodes(view, id, []);
      } catch {
        // An optional hint must not turn a readable Page into a failed read.
        this.omittedAt = Math.max(this.omittedAt, at);
        result = null;
      }
      projections.set(key, result);
      return result;
    };
    // Prefer newest observations when a large batch exceeds the read budget.
    const pending = this.pending;
    this.pending = [];
    for (const event of pending.toReversed()) {
      if (!A.hasHeads(doc, event.heads) || !A.hasHeads(doc, event.beforeHeads)) {
        this.omittedAt = Math.max(this.omittedAt, event.at);
        continue;
      }
      this.project(A.view(doc, event.heads), event, projectNodes);
    }
    // Later deletes may belong to an omitted observation. Never expose stale
    // ids: validate only blocks with retained activity against this read.
    const live = new Map<string, Set<string | null> | null>();
    for (const [key, edit] of this.edits) {
      if (!live.has(edit.block)) {
        const nodes = projectNodes(doc, edit.block, edit.at);
        live.set(edit.block, nodes && new Set(nodes.map((node) => node.node_id)));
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
}
