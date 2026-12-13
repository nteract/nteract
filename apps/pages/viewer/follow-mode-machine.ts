// Explicit state machine for Follow Mode and unified participant presence
// projection. Shared by the header avatar stack, the floating Follow Mode pill,
// and the left-rail TOC presence pips.
import { readableForegroundForColor } from "@nteract/identity";
import {
  resolvePeerSelection,
  type PresencePageDoc,
  type ResolvedPeerSelection,
} from "../model/presence.ts";
import { activityIdentity } from "./activity.ts";
import { presenceColor } from "./presence-color.ts";

export type FollowModeState =
  | Readonly<{ name: "idle" }>
  | Readonly<{
      name: "following";
      targetKey: string;
      lastTarget: string | null;
    }>;

export type FollowModeEvent =
  | {
      type: "toggle";
      targetKey: string;
      blockId: string | null;
      outlineItemId?: string | null;
    }
  | {
      type: "presenceUpdated";
      presentKeys: ReadonlySet<string>;
      blockId: string | null;
      outlineItemId?: string | null;
    }
  | { type: "userScrolled" }
  | { type: "stop" }
  | { type: "pageChanged" };

export type FollowModeEffect = {
  type: "scrollToTarget";
  blockId: string | null;
  outlineItemId: string | null;
} | null;

export const FOLLOW_MODE_IDLE: FollowModeState = Object.freeze({ name: "idle" });

function resolvedTargetKey(
  blockId: string | null | undefined,
  outlineItemId: string | null | undefined,
): string | null {
  if (outlineItemId) return outlineItemId;
  if (blockId) return `block:${blockId}`;
  return null;
}

export function stepFollowMode(
  state: FollowModeState,
  event: FollowModeEvent,
): { state: FollowModeState; effect: FollowModeEffect } {
  switch (event.type) {
    case "toggle": {
      if (state.name === "following" && state.targetKey === event.targetKey) {
        return { state: FOLLOW_MODE_IDLE, effect: null };
      }
      const nextTarget = resolvedTargetKey(event.blockId, event.outlineItemId);
      return {
        state: Object.freeze({
          name: "following",
          targetKey: event.targetKey,
          lastTarget: nextTarget,
        }),
        effect: nextTarget
          ? {
              type: "scrollToTarget",
              blockId: event.blockId,
              outlineItemId: event.outlineItemId ?? null,
            }
          : null,
      };
    }
    case "presenceUpdated": {
      if (state.name !== "following") return { state, effect: null };
      if (!event.presentKeys.has(state.targetKey)) {
        return { state: FOLLOW_MODE_IDLE, effect: null };
      }
      const nextTarget = resolvedTargetKey(event.blockId, event.outlineItemId);
      if (nextTarget && nextTarget !== state.lastTarget) {
        return {
          state: Object.freeze({
            name: "following",
            targetKey: state.targetKey,
            lastTarget: nextTarget,
          }),
          effect: {
            type: "scrollToTarget",
            blockId: event.blockId,
            outlineItemId: event.outlineItemId ?? null,
          },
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
  icon: string | null;
  avatar: string | null;
  color: { background: string; foreground: string };
  status: string;
  isEditing: boolean;
  blockId: string | null;
  caretOffset: number | null;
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
  selection?:
    | ResolvedPeerSelection
    | {
        status?: string;
        kind?: string;
        block_id?: string;
        caret_utf16?: number;
        start_utf16?: number;
      }
    | null;
};

type AgentLike = {
  key: string;
  principal?: string;
  displayName?: string;
  driver?: string;
  actor?: string | null;
  agent?: string | null;
  icon?: string | null;
  avatar?: string | null;
  session?: string | null;
  presence?: {
    state: string;
    icon?: string | null;
    avatar?: string | null;
    targets?: ReadonlyArray<{ kind: string; block_id?: string; start_utf16?: number }>;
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

// Primary brand colors for well-known agent harnesses, used when only one
// session of that brand is active on the Page so highlights stay recognizable
// instead of landing on arbitrary hash colors.
const AGENT_BRAND_COLOR: Record<string, string> = {
  claude: "#D97757",
  kilo: "#EAB308",
  gemini: "#4285F4",
  codex: "#10A37F",
  openai: "#10A37F",
  cursor: "#6366F1",
  copilot: "#8B5CF6",
  githubcopilot: "#8B5CF6",
};

function agentBrandKey(driver: string | null | undefined, agentName: string | null): string | null {
  const raw = `${driver ?? ""} ${agentName ?? ""}`.toLowerCase();
  for (const key of Object.keys(AGENT_BRAND_COLOR)) {
    if (raw.includes(key)) return key;
  }
  return null;
}

function initialsFor(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return "?";
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return `${parts[0][0] ?? ""}${parts[parts.length - 1][0] ?? ""}`.toUpperCase();
}

type ResolvedPassageLike = {
  block_id?: string;
  start_utf16?: number;
  progress?: { progress_id?: string };
};

function agentPrimaryTarget(
  agent: AgentLike,
  passagesByProgress: ReadonlyMap<string, { blockId: string; caretOffset: number | null }>,
  doc?: PresencePageDoc | null,
): { blockId: string | null; caretOffset: number | null } {
  for (const item of agent.progress ?? []) {
    const resolved = passagesByProgress.get(item.progress_id);
    if (resolved) return resolved;
  }
  for (const target of agent.presence?.targets ?? []) {
    if (typeof target.block_id === "string" && target.block_id.length > 0) {
      if (typeof target.start_utf16 === "number") {
        return { blockId: target.block_id, caretOffset: target.start_utf16 };
      }
      if (doc && target.kind === "text") {
        const resolved = resolvePeerSelection(doc, target) as {
          status?: string;
          caret_utf16?: number;
          start_utf16?: number;
        } | null;
        if (resolved?.status === "attached") {
          const offset =
            typeof resolved.caret_utf16 === "number"
              ? resolved.caret_utf16
              : typeof resolved.start_utf16 === "number"
                ? resolved.start_utf16
                : null;
          return { blockId: target.block_id, caretOffset: offset };
        }
      }
      return { blockId: target.block_id, caretOffset: null };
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
        const start =
          "start_utf16" in target && typeof target.start_utf16 === "number"
            ? target.start_utf16
            : null;
        return { blockId: target.block_id, caretOffset: start };
      }
    }
  }
  return { blockId: null, caretOffset: null };
}

/**
 * Project live agents and browser peers into a unified list of clickable
 * participants for the header avatar stack, Follow Mode, and TOC pips.
 */
export function presenceParticipants({
  agents,
  peers,
  passages = [],
  doc = null,
}: {
  agents: readonly AgentLike[];
  peers: readonly PeerLike[];
  passages?: readonly ResolvedPassageLike[];
  doc?: PresencePageDoc | null;
}): PresenceParticipant[] {
  const result: PresenceParticipant[] = [];
  const passagesByProgress = new Map<string, { blockId: string; caretOffset: number | null }>();
  for (const passage of passages) {
    const progressId = passage.progress?.progress_id;
    if (!progressId || !passage.block_id || passagesByProgress.has(progressId)) continue;
    passagesByProgress.set(progressId, {
      blockId: passage.block_id,
      caretOffset: typeof passage.start_utf16 === "number" ? passage.start_utf16 : null,
    });
  }

  for (const peer of peers) {
    const profile = peer.profile ?? { displayName: peer.displayName };
    const idInfo = activityIdentity(profile);
    const principal = profile?.principal ?? null;
    const driver = profile?.driver ?? "Browser";
    const color = presenceColor(principal ?? peer.id, driver, profile?.agent ?? null);
    const selection = peer.selection as
      | {
          status?: string;
          kind?: string;
          block_id?: string;
          caret_utf16?: number;
          start_utf16?: number;
        }
      | null
      | undefined;
    const attached = selection?.status === "attached";
    const blockId = attached && typeof selection.block_id === "string" ? selection.block_id : null;
    const caretOffset = attached
      ? typeof selection.caret_utf16 === "number"
        ? selection.caret_utf16
        : typeof selection.start_utf16 === "number"
          ? selection.start_utf16
          : null
      : null;
    const status = attached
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
        icon: null,
        avatar: null,
        color,
        status,
        isEditing: attached,
        blockId,
        caretOffset,
        principal,
        progress: [],
      }),
    );
  }

  const brandCounts = new Map<string, number>();
  for (const agent of agents) {
    const idInfo = activityIdentity(agent);
    const brand = agentBrandKey(agent.driver, idInfo.agentName);
    if (brand) brandCounts.set(brand, (brandCounts.get(brand) ?? 0) + 1);
  }

  for (const agent of agents) {
    const idInfo = activityIdentity(agent);
    const labelBase =
      idInfo.agentName ?? (idInfo.delegated ? (idInfo.driver ?? idInfo.name) : idInfo.name);
    const name = agent.agent ? `${labelBase} · ${agent.agent}` : labelBase;
    const brand = agentBrandKey(agent.driver, idInfo.agentName);
    const brandHex = brand && brandCounts.get(brand) === 1 ? AGENT_BRAND_COLOR[brand] : null;
    const color = brandHex
      ? { background: brandHex, foreground: readableForegroundForColor(brandHex) }
      : presenceColor(
          agent.principal ?? agent.key,
          agent.driver,
          agent.agent ?? null,
          agent.session ?? null,
        );
    const rawState = agent.presence?.state ?? (agent.progress.length > 0 ? "active" : "idle");
    const status = AGENT_STATE_LABEL[rawState] ?? "Active";
    const { blockId, caretOffset } = agentPrimaryTarget(agent, passagesByProgress, doc);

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
        icon: idInfo.actor ? null : (agent.icon ?? agent.presence?.icon ?? null),
        avatar: idInfo.actor ? null : (agent.avatar ?? agent.presence?.avatar ?? null),
        color,
        status,
        isEditing: rawState === "active",
        blockId,
        caretOffset,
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
