import * as A from "@automerge/automerge/slim";
import { nativeBlock } from "./wordgard-binding.ts";
import { commentTables } from "../model/comment-table.ts";
import { CellSelection } from "wordgard/table";
import { Decoration } from "wordgard/editor";
import { rangeHighlights } from "./range-highlights.ts";
import { selectedEmbedLabel, selectionContext } from "../model/comments.ts";
import { isBlankBlock } from "../model/richtext-format.ts";
import { resolvePeerSelection } from "../model/presence.ts";
import {
  activityIdentity,
  agentKey,
  agentStateAt,
  newestProgressFirst,
  progressPassages,
} from "./activity.ts";
import { monotonicNow } from "./monotonic.ts";
import { presenceColor } from "./presence-color.ts";

export type WGDoc = import("wordgard/doc").Plot.Doc;
export type ChangeSet = import("wordgard/doc").ChangeSet;
export type GardSelection = import("wordgard/state").GardSelection;
export type Wordgard = import("wordgard/editor").Wordgard;
export type PageDoc = import("../types/pages.d.ts").PageDoc;
export type CommentPageDoc = import("../model/comments.ts").CommentPageDoc;
export type SelectionAnchor = import("../model/comments.ts").SelectionAnchor;
export type SelectionContext = import("../model/comments.ts").SelectionContext;
export type CommentAnchor = import("../model/comments-doc.ts").CommentAnchor;
export type PeerSelectionPayload = import("../model/presence.ts").PeerSelectionPayload;
export type ActivityAgentItem = import("./activity.ts").ActivityAgentItem;
export type ActivityProgressItem = import("./activity.ts").ActivityProgressItem;
export type ActivitySessionLike = import("./activity.ts").ActivitySessionLike;
export type PeerActivityRecord = import("./activity.ts").PeerActivityRecord;
export type ProjectionMap = { wgToAm: readonly number[]; amToWg: readonly number[] };
export type CurrentProjection = { doc: WGDoc; map: ProjectionMap };
export type PresenceColor = { background: string; foreground: string };
export type AttestedIdentity = {
  principal?: string | null;
  displayName?: string | null;
  driver?: string | null;
  actor?: string | null;
  agent?: string | null;
  session?: string | null;
};
export type CollaborationPeerRecord = PeerActivityRecord & {
  value?: PeerSelectionPayload | null;
  displayName?: string | null;
  profile?: { principal?: string | null; driver?: string | null } | null;
};
export type CachedPeerRecord = CollaborationPeerRecord & { object: string };
export type CollaborationReplica = {
  doc: PageDoc;
  now?: () => number;
  peers?: Iterable<[string, CollaborationPeerRecord]>;
  agentProgress?: Map<string, ActivityProgressItem>;
  agentPresence?: Map<string, ActivityAgentItem>;
  publishPresence: (payload: PeerSelectionPayload) => void;
  changeIdentity?: (hash: string) => AttestedIdentity | null | undefined;
  attestedActor?: (hash: string) => string | null | undefined;
  actorIdentity?: (actor: string) => AttestedIdentity | null | undefined;
  canWrite?: boolean;
};
export type CommentThreadLike = { id: string; state: string; target?: CommentAnchor | null };
export type CommentRange = { id: string; from: number; to: number; state: string; cell?: true };
type AnchorRanges = WeakMap<
  object,
  { map: ProjectionMap | null | undefined; ranges: Omit<CommentRange, "id" | "state">[] }
>;
export type ChangeOpRange = { hash: string; actor: string; startOp: number; maxOp: number };
export type CollaborationChangeEvent = {
  remote?: boolean;
  actors?: readonly string[];
  changes?: ChangeSet;
  nativeAfter?: import("../sync/client.ts").ClientDoc | null;
  after?: CurrentProjection | null;
  changeOps?: readonly ChangeOpRange[];
};
export type IlluminationMark = {
  object: string;
  first: string;
  last: string;
  actors: string[];
  hash: string | null;
  actor: string | null;
  until: number;
};
export type AgentMarkBase = {
  session: string;
  displayName: string;
  tag: string;
  title: string;
  color: PresenceColor;
  idle: boolean;
  message: string;
};
export type AgentMark =
  | (AgentMarkBase & { type: "dot" })
  | (AgentMarkBase & {
      type: "caret";
      from: number;
      to: number;
      position: number;
      fillUntil: number;
      anchor: string;
    })
  | (AgentMarkBase & { type: "hit" | "passage"; from: number; to: number });
export type CollaborationOverlayEntry =
  | {
      type: "caret";
      session: string;
      displayName: string;
      color: PresenceColor;
      position: number;
      tag?: string;
      title?: string;
      idle?: boolean;
      message?: string;
      anchor?: string;
    }
  | {
      type: "dot";
      session: string;
      displayName: string;
      tag: string;
      title: string;
      color: PresenceColor;
      idle: boolean;
      message: string;
    }
  | {
      type: "bar";
      session: string;
      label: string;
      title: string;
      color: PresenceColor;
      from: number;
      to: number;
    };

const pathFor = (id: string) => ["blocks", id, "richText"];
const presenceTTL = 30000;
const illuminationTTL = 2000;
// How long a write's selection fills the changed text before it collapses to
// a caret at its end: select, then change.
export const SELECT_BEAT_MS = 600;

const textObject = (doc: import("../sync/client.ts").ClientDoc | null | undefined, id: string) => {
  const block = nativeBlock(doc, id);
  return block ? A.getObjectId(block, "richText") : undefined;
};

const mapped = (mapping: readonly number[] | null | undefined, position: number): number | null => {
  const value = mapping?.[position];
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
};

function selectionRange(
  replica: { doc?: PageDoc | null },
  id: string,
  selection: Pick<GardSelection, "anchor" | "head"> | null | undefined,
  map: ProjectionMap | null | undefined,
): { from: number; to: number; backward: boolean } | null {
  const source = replica.doc?.blocks?.[id]?.richText;
  if (typeof source !== "string" || !selection) return null;
  const anchor = mapped(map?.wgToAm, selection.anchor);
  const head = mapped(map?.wgToAm, selection.head);
  if (anchor === null || head === null || anchor > source.length || head > source.length)
    return null;
  return { from: Math.min(anchor, head), to: Math.max(anchor, head), backward: anchor > head };
}

export function publishWordgardSelection(
  replica: Pick<CollaborationReplica, "doc" | "publishPresence">,
  id: string,
  editor: Pick<Wordgard, "hasFocus" | "state"> | null | undefined,
  map: ProjectionMap | null | undefined,
) {
  if (!editor?.hasFocus) return;
  const range = selectionRange(replica, id, editor?.state.selection, map);
  if (!range) return;
  const path = pathFor(id);
  replica.publishPresence({
    block_id: id,
    start: A.getCursor(replica.doc, path, range.from, "after"),
    end: A.getCursor(replica.doc, path, range.to, range.to === range.from ? "after" : "before"),
    backward: range.backward,
    heads: A.getHeads(replica.doc),
  });
}

// Keep the existing tool/comment contract: captureCommentDraft immediately
// turns this occurrence into native cursors before a composer can lose focus.

export function wordgardCommentSelection(
  replica: { doc?: PageDoc | null },
  id: string,
  editor: Pick<Wordgard, "state"> | null | undefined,
  map: ProjectionMap | null | undefined,
  selection: Pick<GardSelection, "anchor" | "head"> | null | undefined = editor?.state.selection,
): (import("./comment-draft.ts").CommentDraftSelection & { label?: "Chart" | "Image" }) | null {
  if (selection instanceof CellSelection) {
    // Wordgard's anchor and head cover only the active cell. Its ranges
    // are in document order, including empty cells, in either drag direction.
    const { ranges } = selection;
    const first = mapped(map?.wgToAm, ranges[0].from - 1);
    const last = mapped(map?.wgToAm, ranges[ranges.length - 1].from - 1);
    const source = replica.doc?.blocks[id]?.richText;
    if (
      first === null ||
      last === null ||
      source?.[first] !== "\ufffc" ||
      source[last] !== "\ufffc"
    )
      return null;
    return {
      cells: { first, last },
      text: ranges.length === 1 ? "Cell" : `${ranges.length} cells`,
    };
  }
  const range = selectionRange(replica, id, selection, map);
  if (!range || range.from === range.to || !replica.doc) return null;
  const source = replica.doc.blocks[id].richText;
  const text = source.slice(range.from, range.to);
  // A lone chart or image is a comment target; other structure alone is not.
  const label = selectedEmbedLabel(replica.doc, id, range.from, range.to);
  if (!label && !text.replaceAll("\ufffc", "").trim()) return null;
  let occurrence = 0;
  let index = -1;
  while ((index = source.indexOf(text, index + 1)) >= 0 && index <= range.from) occurrence++;
  return { text, occurrence, ...(label && { label }) };
}

/**
 * Editor ranges for the threads anchored in block `id`. A thread anchored in
 * another block is skipped before its cursors are resolved. `cache` (a
 * WeakMap) keeps each target's resolution for as long as the block's
 * projection map is the same object: the binding replaces the map whenever
 * this block's text changes, so selection changes and edits to other blocks
 * reuse it.
 */
export function wordgardCommentRanges(
  doc: PageDoc,
  id: string,
  map: ProjectionMap | null | undefined,
  threads: readonly CommentThreadLike[],
  cache: AnchorRanges | null = null,
): CommentRange[] {
  if (!textObject(doc, id)) return [];

  let tables: ReturnType<typeof commentTables> | undefined;
  const resolve = (target: SelectionAnchor) => {
    const hit = cache?.get(target);
    if (hit && hit.map === map) return hit.ranges;
    const ranges: Omit<CommentRange, "id" | "state">[] = [];
    const context = selectionContext(doc, target, {
      tables: target.cells ? (tables ??= commentTables(doc)) : undefined,
      onCell(start, end) {
        const from = mapped(map?.amToWg, start),
          to = mapped(map?.amToWg, end);
        if (from !== null && to !== null && from > 0)
          ranges.push({ from: from - 1, to: to + 1, cell: true });
      },
    });
    if (context?.status !== "attached" || context.start.blockId !== id) return [];
    if (!target.cells) {
      const from = mapped(map?.amToWg, context.start.offsetUtf16);
      const to = mapped(map?.amToWg, context.end.offsetUtf16);
      if (from !== null && to !== null && from < to) ranges.push({ from, to });
    }
    cache?.set(target, { map, ranges });
    return ranges;
  };
  return threads.flatMap((thread) => {
    if (thread.target?.kind !== "selection" || thread.target.anchor?.blockId !== id) return [];
    return resolve(thread.target).map((range) => ({
      ...range,
      id: thread.id,
      state: thread.state,
    }));
  });
}

// Ephemeral presentation only. PageSession owns the document, transport,
// authenticated names, and permissions. The caller owns subscriptions/timers.
/**
 * The parts of [from, to) outside every claimed range.
 */
function unclaimed(
  from: number,
  to: number,
  claimed: readonly [number, number][],
): [number, number][] {
  let pieces: [number, number][] = [[from, to]];
  for (const [start, end] of claimed)
    pieces = pieces.flatMap(([a, b]) =>
      end <= a || start >= b
        ? ([[a, b]] as [number, number][])
        : ([...(a < start ? [[a, start]] : []), ...(end < b ? [[end, b]] : [])] as [
            number,
            number,
          ][]),
    );
  return pieces;
}

export function createWordgardCollaboration({
  replica,
  id,
  getEditor,
  getCurrent,
  getThreads = () => [],
  getTarget = () => null,
  getDraft = () => null,
  // The replica's monotonic clock, which stamps its peers' `at`.
  now = () => replica.now?.() ?? monotonicNow(),
}: {
  replica: CollaborationReplica;
  id: string;
  getEditor: () => Wordgard | null | undefined;
  getCurrent: () => CurrentProjection | null | undefined;
  getThreads?: () => readonly CommentThreadLike[];
  getTarget?: () =>
    | string
    | { id?: string; thread_id?: string; source?: string }
    | null
    | undefined;
  getDraft?: () => { target?: CommentAnchor | null } | null | undefined;
  now?: () => number;
}) {
  const visiblePeers: Map<string, CachedPeerRecord> = new Map();
  // When each agent write (agent id and seq) first resolved in this block.

  const beats: Map<string, number> = new Map();

  let illumination: IlluminationMark[] = [];
  const hasBlockContent = (doc: Parameters<typeof nativeBlock>[0]) => {
    const block = nativeBlock(doc, id);
    if (!block || typeof block.richText !== "string") return false;
    return !isBlankBlock(block as unknown as A.Doc<{ richText: string }>);
  };
  let hadContent = hasBlockContent(replica.doc);
  const activeId = () => {
    const target = getTarget();
    return typeof target === "string" ? target : (target?.id ?? target?.thread_id);
  };

  const anchors: AnchorRanges = new WeakMap();
  const commentRanges = () =>
    wordgardCommentRanges(replica.doc, id, getCurrent()?.map, getThreads(), anchors);

  function peers() {
    const doc = replica.doc;
    const object = textObject(doc, id);
    const current = getCurrent();
    if (!object || !current) {
      visiblePeers.clear();
      return [];
    }
    const resolved = [];

    const present: Set<string> = new Set();
    for (const [session, latest] of replica.peers ?? []) {
      present.add(session);
      if (latest.value?.block_id !== id || now() - latest.at > presenceTTL) {
        visiblePeers.delete(session);
        continue;
      }

      const resolve = (peer: CachedPeerRecord | undefined) => {
        if (!peer || !peer.value || peer.object !== object || now() - peer.at > presenceTTL)
          return null;
        try {
          if (!A.hasHeads(doc, peer.value.heads)) return null;
          const from = mapped(
            current.map.amToWg,
            A.getCursorPosition(doc, pathFor(id), peer.value.start),
          );
          const to = mapped(
            current.map.amToWg,
            A.getCursorPosition(doc, pathFor(id), peer.value.end),
          );
          if (from === null || to === null || from > current.doc.length || to > current.doc.length)
            return null;
          return {
            session,
            from: Math.min(from, to),
            to: Math.max(from, to),
            caret: peer.value.backward ? from : to,
            displayName: latest.displayName || "Collaborator",
            color: presenceColor(latest.profile?.principal ?? session, latest.profile?.driver),
          };
        } catch {
          return null;
        }
      };
      const candidate = { ...latest, object };
      const value = resolve(candidate);
      if (value) {
        visiblePeers.set(session, candidate);
        resolved.push(value);
      } else {
        // A new cursor can outrun its document change. Keep the last causal
        // cursor for this session/object until the change arrives or it expires.
        const previous = resolve(visiblePeers.get(session));
        if (previous) resolved.push(previous);
        else visiblePeers.delete(session);
      }
    }
    for (const session of visiblePeers.keys())
      if (!present.has(session)) visiblePeers.delete(session);
    return resolved;
  }

  // Agent presence resolved for this block. Text targets carry editor
  // positions; a write's fill shows only during its select beat.

  function agentMarks(): AgentMark[] {
    const doc = replica.doc;
    const map = getCurrent()?.map;
    if (!textObject(doc, id) || !map) return [];
    const at = now();

    const marks: AgentMark[] = [];

    const live: Set<string> = new Set();
    // The newest live progress message per agent rides on its caret.

    const messages: Map<string, ActivityProgressItem> = new Map();
    for (const progress of replica.agentProgress?.values() ?? []) {
      if (progress.until <= at) continue;
      const key = agentKey(progress);
      const existing = messages.get(key);
      if (!existing || newestProgressFirst(progress, existing) < 0) messages.set(key, progress);
    }
    for (const agent of replica.agentPresence?.values() ?? []) {
      if (agent.until <= at) continue;
      const identity = activityIdentity(agent);
      const message = messages.get(agentKey(agent))?.message ?? "";
      // The state on this clock: a published "active" record may have faded
      // since, with no new roster to say so. Opacity and the select beat
      // both follow it, so a target that attaches late never fills an idle
      // caret.
      const state = agentStateAt(agent, at);
      const base = {
        session: `agent:${agent.agent_id}`,
        // Verified actor: "Agent 019e2a · Kyle". Client-declared: "Kyle's Kilo · release agent".
        displayName: identity.agentName
          ? `${identity.agentName} · ${identity.name}`
          : [`${identity.name}'s ${identity.driver}`, agent.agent].filter(Boolean).join(" · "),
        tag: "agent",
        title: identity.agentName
          ? identity.label
          : agent.agent
            ? `${identity.label} (${agent.agent})`
            : identity.label,
        color: agent.actor
          ? presenceColor(agent.principal, agent.actor, undefined, agent.session)
          : presenceColor(agent.principal, agent.driver, agent.agent, agent.session),
        idle: state === "idle",
        message,
      };
      for (const target of agent.targets) {
        if (target.block_id !== id) continue;
        if (target.kind === "block") {
          marks.push({ ...base, type: "dot" });
          continue;
        }
        const range = resolvePeerSelection(doc, target);
        if (range?.status !== "attached") continue;
        const from = mapped(map.amToWg, range.start_utf16);
        const to = mapped(map.amToWg, range.end_utf16);
        if (from === null || to === null) continue;
        if (target.kind === "text") {
          const key = `${agent.agent_id}:${agent.seq}`;
          live.add(key);
          if (!beats.has(key)) beats.set(key, at);
          const startedAt = beats.get(key) ?? at;
          const beat = state === "active" && from < to ? startedAt + SELECT_BEAT_MS : 0;
          // The write this caret marks. Idle fades and text shifting the caret
          // keep it; only the agent's next record changes it.
          const anchor = `${key}:${target.end}`;
          marks.push({ ...base, type: "caret", from, to, position: to, fillUntil: beat, anchor });
        } else marks.push({ ...base, type: target.kind, from, to });
      }
    }
    for (const key of beats.keys()) if (!live.has(key)) beats.delete(key);
    return marks;
  }

  // The change ({ hash, actor, startOp, maxOp }) that wrote the character a
  // cursor names, or null: cursors read "counter@actor", and each change
  // covers ops startOp..maxOp of its actor.
  // `byActor` holds each actor's changes sorted by startOp. One actor's
  // changes never overlap in op counters, so a binary search finds the change
  // covering a counter in O(log changes), even for a large batch from the
  // single actor the host uses for API agents.

  function writtenBy(cursor: unknown, byActor: Map<string, ChangeOpRange[]>): ChangeOpRange | null {
    if (typeof cursor !== "string") return null;
    const at = cursor.indexOf("@");
    if (at < 1) return null;
    const counter = Number(cursor.slice(0, at));
    const changes = byActor.get(cursor.slice(at + 1));
    if (!changes || !Number.isSafeInteger(counter)) return null;
    let low = 0,
      high = changes.length - 1;
    while (low <= high) {
      const middle = (low + high) >> 1;
      const change = changes[middle];
      if (counter < change.startOp) high = middle - 1;
      else if (counter > change.maxOp) low = middle + 1;
      else return change;
    }
    return null;
  }

  function observeChange(event: CollaborationChangeEvent) {
    const doc = event.nativeAfter;
    if (event.remote === false) {
      if (!hadContent && hasBlockContent(doc)) hadContent = true;
      return;
    }
    if (!event.actors?.length || !event.changes) return;
    // The first remote sync into an empty editor is the opening load, not a
    // live peer edit: absorb it without flashing `.remote-edit`.
    if (!hadContent) {
      if (hasBlockContent(doc)) hadContent = true;
      return;
    }
    const source = nativeBlock(doc, id)?.richText;
    const object = textObject(doc, id);
    const map = event.after?.map ?? getCurrent()?.map;
    if (!doc || typeof source !== "string" || !object || !map) return;

    const byActor: Map<string, ChangeOpRange[]> = new Map();
    for (const change of event.changeOps ?? []) {
      let list = byActor.get(change.actor);
      if (!list) {
        list = [];
        byActor.set(change.actor, list);
      }
      list.push(change);
    }
    for (const changes of byActor.values()) changes.sort((a, b) => a.startOp - b.startOp);
    const actors = event.actors;
    event.changes.iterChangedRanges((_oldFrom, _oldTo, newFrom, newTo) => {
      const from = mapped(map.wgToAm, newFrom);
      const to = mapped(map.wgToAm, newTo);
      if (from === null || to === null || from >= to || to > source.length) return;
      const text = source.slice(from, to);
      if (!text.replaceAll("\ufffc", "").trim()) return;
      // One mark per run of characters written by the same change, so adjacent
      // inserts from two authors in one batch keep their own colors. Characters
      // no change in this batch wrote (formatting on old text) have no known
      // author: they get a mark with no hash or actor, drawn in the neutral color.
      const path = pathFor(id);
      let start = from;

      let owner: ChangeOpRange | null | symbol | undefined;
      for (let at = from; at <= to; ) {
        const point = at < to ? source.codePointAt(at) : undefined;
        const width = point !== undefined && point > 0xffff ? 2 : 1;
        const next = at < to ? writtenBy(A.getCursor(doc, path, at, "after"), byActor) : Symbol();
        if (at === from) owner = next;
        else if (next !== owner) {
          const run = source.slice(start, at);
          if (run.replaceAll("\ufffc", "").trim()) {
            // Anchor the final character, not the next character after the run:
            // deleting the received text must not illuminate surviving text.
            const tail = Array.from(run).at(-1);
            const last = at - (tail?.length ?? 1);
            const ownerOp = owner && typeof owner === "object" ? owner : null;
            illumination.push({
              object,
              first: A.getCursor(doc, path, start, "after"),
              last: A.getCursor(doc, path, last, "before"),
              actors: [...new Set(actors)],
              hash: ownerOp?.hash ?? null,
              actor: ownerOp?.actor ?? null,
              until: now() + illuminationTTL,
            });
          }
          start = at;
          owner = next;
        }
        if (at === to) break;
        at += width;
      }
    });
    illumination = illumination.filter((mark) => mark.until > now()).slice(-128);
  }

  function decorateComments(
    cells: boolean,
    paint: (range: CommentRange, attributes: Record<string, string>) => void,
  ) {
    const target = getTarget();
    const created = typeof target === "object" && target?.source === "created";
    for (const range of commentRanges()) {
      if (!!range.cell !== cells || (range.state !== "open" && range.id !== activeId())) continue;
      const active = range.id === activeId();
      paint(range, {
        class:
          "comment-passage" +
          (active ? " comment-passage-active" : "") +
          (active && created ? " comment-passage-created" : ""),
        "data-comment-thread": range.id,
      });
    }
    const draft = getDraft();
    if (draft?.target?.kind === "selection" && !!draft.target.cells === cells) {
      for (const range of wordgardCommentRanges(
        replica.doc,
        id,
        getCurrent()?.map,
        [{ id: "draft", state: "open", target: draft.target }],
        anchors,
      ))
        paint(range, { class: "comment-draft-passage", "data-comment-draft": "" });
    }
  }

  // Decorate the cell itself so an empty cell also has a visible target.
  function cellComments() {
    const entries: [Decoration.Point, number][] = [];
    decorateComments(true, (range, attrs) =>
      entries.push([Decoration.Point.attributes(attrs), range.from]),
    );
    // Threads arrive in creation order. A newly sent draft can also
    // overlap its stored thread for one paint.
    return Decoration.Point.set(entries.sort((a, b) => a[1] - b[1]));
  }

  function ranges() {
    const entries: [Decoration.Range, number, number][] = [];

    const add = (from: number, to: number, attributes: Record<string, string>) => {
      const currentDoc = getCurrent()?.doc;
      if (from < to && currentDoc)
        entries.push(...rangeHighlights(currentDoc, from, to, attributes));
    };
    for (const peer of peers())
      add(peer.from, peer.to, {
        class: "peer-selection",
        title: peer.displayName,
        style: `--peer-color: ${peer.color.background}`,
      });
    for (const mark of agentMarks()) {
      if (mark.type === "dot") continue;
      const filled = mark.type === "hit" || (mark.type === "caret" && mark.fillUntil > now());
      if (filled)
        add(mark.from, mark.to, {
          class: "agent-selection",
          title: mark.type === "hit" ? `${mark.title} is reading` : mark.title,
          style: `--peer-color: ${mark.color.background}`,
        });
    }
    for (const passage of progressPassages(replica, now())) {
      if (passage.block_id !== id) continue;
      const map = getCurrent()?.map;
      const from = mapped(map?.amToWg, passage.start_utf16);
      const to = mapped(map?.amToWg, passage.end_utf16);
      if (from === null || to === null) continue;
      add(from, to, {
        class: "agent-progress-passage",
        title: `${activityIdentity(passage.progress).label}: ${passage.progress.message}`,
        "data-progress-id": passage.progress.progress_id,
        "data-progress-target": String(passage.index),
      });
    }
    decorateComments(false, (range, attrs) => add(range.from, range.to, attrs));
    const doc = replica.doc;
    const object = textObject(doc, id);
    const current = getCurrent();
    illumination = illumination.filter((mark) => mark.until > now() && mark.object === object);
    // Each character carries the newest edit mark that covers it. A later
    // edit inside an earlier one, such as typing into text that just arrived,
    // takes its characters out of the earlier mark, so their underline and
    // title name only the later author.

    const claimed: [number, number][] = [];
    for (const mark of [...illumination].reverse()) {
      try {
        const path = pathFor(id);
        const last = A.getCursorPosition(doc, path, mark.last);
        if (A.getCursor(doc, path, last, "before") !== mark.last) continue;
        const point = doc.blocks[id].richText.codePointAt(last);
        if (point === undefined) continue;
        const from = mapped(current?.map.amToWg, A.getCursorPosition(doc, path, mark.first));
        const to = mapped(current?.map.amToWg, last + (point > 0xffff ? 2 : 1));
        if (from === null || to === null) continue;
        // The underline takes the editor's own caret color when the host
        // attests who they are; otherwise the neutral edit color. A tool
        // edit's change hash names its agent. A person is named only for a
        // change hash the host attested from that change's own signed commit
        // record, to the actor that change carries; their profile is colored
        // like their caret. A change that reached the host only inside a
        // fragment has no attested hash and stays neutral, whatever its actor.
        // The host never publishes its own shared actor, so agents' edits are
        // never named by actor.
        const tool = mark.hash ? replica.changeIdentity?.(mark.hash) : null;
        const person =
          !tool && mark.hash && mark.actor && replica.attestedActor?.(mark.hash) === mark.actor
            ? replica.actorIdentity?.(mark.actor)
            : null;
        const who = tool ?? person;
        const color = tool
          ? tool.actor
            ? presenceColor(tool.principal, tool.actor, undefined, tool.session)
            : presenceColor(tool.principal, tool.driver, tool.agent, tool.session)
          : person
            ? presenceColor(person.principal, person.driver)
            : null;

        const attributes: Record<string, string> = {
          class: "remote-edit",
          // An unattested range never borrows a name: the host's actor would
          // name whichever agent edited last.
          title: who
            ? who.actor
              ? `Edited by ${activityIdentity(who).agentName} · ${who.displayName || "Collaborator"}`
              : `Edited by ${[who.displayName, who.driver, who.agent].filter(Boolean).join(" · ")}`
            : "Edited by a collaborator",
          ...(who?.principal && color ? { style: `--peer-color: ${color.background}` } : {}),
        };
        for (const [start, end] of unclaimed(from, to, claimed)) add(start, end, attributes);
        claimed.push([from, to]);
      } catch {
        // The native text object or selected characters no longer exist.
      }
    }
    entries.sort((a, b) => a[1] - b[1] || a[2] - b[2]);
    return Decoration.Range.set(entries);
  }

  // Render these in the host's out-of-flow overlay. Wordgard owns selections
  // and marks; transient cursor DOM must not be copied by its range renderer.

  function carets(): CollaborationOverlayEntry[] {
    const entries: CollaborationOverlayEntry[] = peers().map(
      ({ session, displayName, caret, color }) => ({
        type: "caret",
        session,
        displayName,
        color,
        position: caret,
      }),
    );

    const reading: Set<string> = new Set();
    for (const mark of agentMarks()) {
      const { session, displayName, tag, color, idle, message } = mark;
      const title = message ? `${mark.title}: ${message}` : mark.title;
      if (mark.type === "caret")
        entries.push({
          type: "caret",
          session,
          displayName,
          tag,
          title,
          color,
          idle,
          message,
          position: mark.position,
          anchor: mark.anchor,
        });
      else if (mark.type === "dot")
        entries.push({ type: "dot", session, displayName, tag, title, color, idle, message });
      else {
        // One reading label per agent, on its first passage or hit.
        const first = !reading.has(session);
        reading.add(session);
        entries.push({
          type: "bar",
          session: `${session}:${mark.from}`,
          label: first ? `${displayName} is reading` : "",
          title,
          color,
          from: mark.from,
          to: mark.to,
        });
      }
    }
    return entries;
  }

  /**
   * Milliseconds until a select beat ends, so the host can repaint it into
   *  a caret. A delay, not a time: the host's timers don't share this clock.
   */
  function nextRepaint(): number | null {
    const at = now();
    const ends = agentMarks()
      .map((mark) => (mark.type === "caret" ? mark.fillUntil : 0))
      .filter((until) => until > at);
    return ends.length ? Math.min(...ends) - at : null;
  }

  function commentsAtPosition(position: number): CommentRange[] {
    return commentRanges()
      .filter((range) => range.state === "open" && range.from <= position && position < range.to)
      .sort((a, b) => a.to - a.from - (b.to - b.from));
  }

  function commentAtPosition(position: number): string | null {
    const matching = commentsAtPosition(position);
    return matching.find((range) => range.id === activeId())?.id ?? matching[0]?.id ?? null;
  }

  function revealThread(
    thread: string | { id?: string } | null | undefined,
    { scroll = true, focus = false }: { scroll?: boolean; focus?: boolean } = {},
  ): boolean {
    const editor = getEditor();
    if (!editor || editor.composing) return false;
    const threadId = typeof thread === "string" ? thread : thread?.id;
    const range = commentRanges().find((range) => range.id === threadId);
    if (!range) return false;
    if (scroll) {
      // A cell range starts before the cell. domAtPos there can return
      // the whole row, which leaves a far-right column out of view.
      const cell = range.cell && editor.nodeDOM(range.from);
      const node = cell || editor.domAtPos(range.from).node;
      const element = node.nodeType === 1 ? (node as Element) : node.parentElement;
      element?.scrollIntoView?.({ block: "center", inline: "nearest" });
    }
    // Revealing a passage normally keeps the reply draft and mobile keyboard
    // alone. Focus is opt-in, and this never replaces the current selection.
    if (focus && replica.canWrite !== false) editor.focus();
    return true;
  }

  return {
    cellComments,
    ranges,
    carets,
    nextRepaint,
    observeChange,
    revealThread,
    commentAtPosition,
    commentsAtPosition,
    destroy() {
      visiblePeers.clear();
      beats.clear();
      illumination = [];
    },
  };
}
