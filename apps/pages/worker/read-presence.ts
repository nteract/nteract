/**
 * A passage in a presence roster (PageActivity.read): a browser selection, a
 * progress target or an agent's marker. `node_id` names its block, null once
 * the block is gone. `quote` is the passage's text in the Page.
 */
export type Passage = { node_id?: string | null; quote?: string; [field: string]: unknown };
export type Participant = { selection?: Passage; [field: string]: unknown };
export type Activity = { targets?: Passage[]; [field: string]: unknown };
/** A block as a read returns it: whole, or `partial` for a run of its nodes. */
export type Roster = {
  participants?: Participant[];
  progress?: Activity[];
  agents?: Activity[];
  [field: string]: unknown;
};
export type ReadBlock = { node_id: string; partial?: boolean };

/**
 * `presence` as one read returns it. A `quote` is Page text, so it stays only
 * where `blocks`, the blocks this read returns, holds the passage's block
 * whole. A read of nodes returns no blocks, and a section or a search returns
 * partial ones: those keep where the passage is and omit its text.
 *
 * Selections, progress targets and agent targets are the three places a
 * roster holds a passage. A list added to the roster with passages of its own
 * needs the same scoping here.
 */
export function presenceFor(presence: Roster, blocks: ReadBlock[] | Iterable<string>): Roster {
  const whole = new Set(
    Array.isArray(blocks) && (blocks.length === 0 || typeof blocks[0] !== "string")
      ? (blocks as ReadBlock[]).filter((block) => !block.partial).map((block) => block.node_id)
      : (blocks as Iterable<string>),
  );

  const scoped = (passage: Passage) => {
    if (passage.quote === undefined) return passage;
    if (typeof passage.node_id === "string" && whole.has(passage.node_id)) return passage;
    const { quote: _quote, ...located } = passage;
    return located;
  };

  const withTargets = (entry: Activity) =>
    Array.isArray(entry.targets) ? { ...entry, targets: entry.targets.map(scoped) } : entry;
  return {
    ...presence,
    ...(presence.participants && {
      participants: presence.participants.map((peer) =>
        peer.selection ? { ...peer, selection: scoped(peer.selection) } : peer,
      ),
    }),
    ...(presence.progress && { progress: presence.progress.map(withTargets) }),
    ...(presence.agents && { agents: presence.agents.map(withTargets) }),
  };
}
