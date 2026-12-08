/**
 * A passage in a presence roster (PageActivity.read): a browser selection, a
 * progress target or an agent's marker. `node_id` names its top-level node,
 * null once gone or detached. `quote` is the passage's text in the Page.
 */
export type Passage = { node_id?: string | null; quote?: string; [field: string]: unknown };
export type Participant = { selection?: Passage; [field: string]: unknown };
export type Activity = { targets?: Passage[]; [field: string]: unknown };
export type Roster = {
  participants?: Participant[];
  progress?: Activity[];
  agents?: Activity[];
  [field: string]: unknown;
};

/**
 * `presence` as one read returns it. A `quote` is Page text, so it stays only
 * when `includeQuotes` is true (a whole-Page read). Narrowed reads (`node_ids`,
 * `section`, `search`) keep where each passage sits and omit its text.
 *
 * Selections, progress targets and agent targets are the three places a
 * roster holds a passage. A list added to the roster with passages of its own
 * needs the same scoping here.
 */
export function presenceFor(presence: Roster, includeQuotes: boolean): Roster {
  const scoped = (passage: Passage) => {
    if (includeQuotes || passage.quote === undefined) return passage;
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
