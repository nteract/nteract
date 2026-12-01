// @ts-check

/**
 * A passage in a presence roster (PageActivity.read): a browser selection, a
 * progress target or an agent's marker. `node_id` names its block, null once
 * the block is gone. `quote` is the passage's text in the Page.
 * @typedef {{ node_id?: string | null, quote?: string, [field: string]: unknown }} Passage
 * @typedef {{ selection?: Passage, [field: string]: unknown }} Participant
 * @typedef {{ targets?: Passage[], [field: string]: unknown }} Activity
 * @typedef {{
 *   participants?: Participant[],
 *   progress?: Activity[],
 *   agents?: Activity[],
 *   [field: string]: unknown,
 * }} Roster
 * A block as a read returns it: whole, or `partial` for a run of its nodes.
 * @typedef {{ node_id: string, partial?: boolean }} ReadBlock
 */

/**
 * `presence` as one read returns it. A `quote` is Page text, so it stays only
 * where `blocks`, the blocks this read returns, holds the passage's block
 * whole. A read without content or of nodes returns no blocks, and a section
 * or a search returns partial ones: those keep where the passage is and omit
 * its text.
 *
 * Selections, progress targets and agent targets are the three places a
 * roster holds a passage. A list added to the roster with passages of its own
 * needs the same scoping here.
 *
 * @param {Roster} presence
 * @param {ReadBlock[]} blocks
 * @returns {Roster}
 */
export function presenceFor(presence, blocks) {
  const whole = new Set(blocks.filter((block) => !block.partial).map((block) => block.node_id));
  /** @param {Passage} passage */
  const scoped = (passage) => {
    if (passage.quote === undefined) return passage;
    if (typeof passage.node_id === "string" && whole.has(passage.node_id)) return passage;
    const { quote: _quote, ...located } = passage;
    return located;
  };
  /** @param {Activity} entry */
  const withTargets = (entry) =>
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
