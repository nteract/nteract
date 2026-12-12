// Explicit state machine for Follow Mode and unified participant presence
// projection. Shared by the header avatar stack, the floating Follow Mode pill,
// and the left-rail TOC presence pips.
import { activityIdentity, type ResolvedPeerSelection } from "./activity.ts";
import { presenceColor } from "./presence-color.ts";

export type FollowModeState =
  | Readonly<{ name: "idle" }>
  | Readonly<{ name: "following"; targetKey: string; lastBlockId: string | null }>;

export type FollowModeEvent =
  | { type: "toggle"; targetKey: string; blockId: string | null }
  | { type: "presenceUpdated"; presentKeys: ReadonlySet<string>; targetBlockId: string | null }
  | { type: "userScrolled" }
  | { type: "stop" }
  | { type: "pageChanged" };

export type FollowModeEffect = { type: "scrollToBlock"; blockId: string } | null;

export const FOLLOW_MODE_IDLE: FollowModeState = Object.freeze({ name: "idle" });

export function stepFollowMode(
  state: FollowModeState,
  event: FollowModeEvent,
): { state: FollowModeState; effect: FollowModeEffect } {
  switch (event.type) {
    case "toggle": {
      if (state.name === "following" && state.targetKey === event.targetKey) {
        return { state: FOLLOW_MODE_IDLE, effect: null };
      }
      return {
        state: Object.freeze({
          name: "following",
          targetKey: event.targetKey,
          lastBlockId: event.blockId,
        }),
        effect: event.blockId ? { type: "scrollToBlock", blockId: event.blockId } : null,
      };
    }
    case "presenceUpdated": {
      if (state.name !== "following") return { state, effect: null };
      if (!event.presentKeys.has(state.targetKey)) {
        return { state: FOLLOW_MODE_IDLE, effect: null };
      }
      if (event.targetBlockId && event.targetBlockId !== state.lastBlockId) {
        return {
          state: Object.freeze({
            name: "following",
            targetKey: state.targetKey,
            lastBlockId: event.targetBlockId,
          }),
          effect: { type: "scrollToBlock", blockId: event.targetBlockId },
        };
      }
      return { state, effect: null };
    }
    case "userScrolled":
    case "stop":
    case "pageChanged": {
      if (state.name === "idle") return { state, effect: null };
      return { state: FOLLOW_MODE_IDLE, effect: null };
    }
  }
}

export type PresenceParticipant = Readonly<{
  key: string;
  kind: "agent" | "peer";
  name: string;
  shortName: string;
  subtitle: string | null;
  initials: string;
  driver: string | null;
  agentName: string | null;
  color: { background: string; foreground: string };
  status: string;
  isEditing: boolean;
  blockId: string | null;
  principal: string | null;
  progress: ReadonlyArray<{ progress_id: string; message: string }>;
}>;

type PeerLike = {
  id: string;
  displayName?: string;
  profile?: {
    principal?: string;
    displayName?: string;
    driver?: string;
    actor?: string | { id?: string } | null;
    agent?: string | null;
  } | null;
  selection?: ResolvedPeerSelection | { status?: string; kind?: string; block_id?: string } | null;
};

type AgentLike = {
  key: string;
  principal?: string;
  displayName?: string;
  driver?: string;
  actor?: string | null;
  agent?: string | null;
  session?: string | null;
  presence?: {
    state: string;
    targets?: ReadonlyArray<{ kind: string; block_id?: string }>;
  } | null;
  progress: ReadonlyArray<{
    progress_id: string;
    message: string;
    targets?: ReadonlyArray<unknown>;
  }>;
};

const AGENT_STATE_LABEL: Record<string, string> = {
  active: "Editing",
  reading: "Reading",
  idle: "Idle",
};

function initialsFor(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return "?";
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return `${parts[0][0] ?? ""}${parts[parts.length - 1][0] ?? ""}`.toUpperCase();
}

function agentPrimaryBlockId(agent: AgentLike): string | null {
  for (const target of agent.presence?.targets ?? []) {
    if (typeof target.block_id === "string" && target.block_id.length > 0) {
      return target.block_id;
    }
  }
  for (const item of agent.progress ?? []) {
    for (const target of item.targets ?? []) {
      if (
        target &&
        typeof target === "object" &&
        "block_id" in target &&
        typeof target.block_id === "string" &&
        target.block_id.length > 0
      ) {
        return target.block_id;
      }
    }
  }
  return null;
}

/**
 * Project live agents and browser peers into a unified list of clickable
 * participants for the header avatar stack, Follow Mode, and TOC pips.
 */
export function presenceParticipants({
  agents,
  peers,
}: {
  agents: readonly AgentLike[];
  peers: readonly PeerLike[];
}): PresenceParticipant[] {
  const result: PresenceParticipant[] = [];

  for (const peer of peers) {
    const profile = peer.profile ?? { displayName: peer.displayName };
    const idInfo = activityIdentity(profile);
    const principal = profile?.principal ?? null;
    const driver = profile?.driver ?? "Browser";
    const color = presenceColor(principal ?? peer.id, driver, profile?.agent ?? null);
    const selection = peer.selection as
      | { status?: string; kind?: string; block_id?: string }
      | null
      | undefined;
    const blockId =
      selection?.status === "attached" && typeof selection.block_id === "string"
        ? selection.block_id
        : null;
    const status =
      selection?.status === "attached"
        ? selection.kind === "selection"
          ? "Selecting"
          : "Editing"
        : "Viewing";

    result.push(
      Object.freeze({
        key: `peer:${peer.id}`,
        kind: "peer",
        name: idInfo.delegated ? `${idInfo.driver ?? idInfo.name}` : idInfo.name,
        shortName: idInfo.name,
        subtitle: idInfo.delegated ? `on behalf of ${idInfo.name}` : "Browser",
        initials: initialsFor(idInfo.name),
        driver: idInfo.delegated ? driver : null,
        agentName: idInfo.agentName,
        color,
        status,
        isEditing: selection?.status === "attached",
        blockId,
        principal,
        progress: [],
      }),
    );
  }

  for (const agent of agents) {
    const idInfo = activityIdentity(agent);
    const labelBase =
      idInfo.agentName ?? (idInfo.delegated ? (idInfo.driver ?? idInfo.name) : idInfo.name);
    const name = agent.agent ? `${labelBase} · ${agent.agent}` : labelBase;
    const color = presenceColor(
      agent.principal ?? agent.key,
      agent.driver,
      agent.agent ?? null,
      agent.session ?? null,
    );
    const rawState = agent.presence?.state ?? (agent.progress.length > 0 ? "active" : "idle");
    const status = AGENT_STATE_LABEL[rawState] ?? "Active";

    result.push(
      Object.freeze({
        key: `agent:${agent.key}`,
        kind: "agent",
        name,
        shortName: agent.agent ?? labelBase,
        subtitle: idInfo.delegated ? `on behalf of ${idInfo.name}` : null,
        initials: initialsFor(agent.agent ?? labelBase),
        driver: agent.driver ?? null,
        agentName: idInfo.agentName,
        color,
        status,
        isEditing: rawState === "active",
        blockId: agentPrimaryBlockId(agent),
        principal: agent.principal ?? null,
        progress: agent.progress.map((item) => ({
          progress_id: item.progress_id,
          message: item.message,
        })),
      }),
    );
  }

  return result;
}
