import { useContext, useEffect, useState } from "react";
import { ChevronDown } from "lucide-react";
import "./page-outline.css";
import { normalizeAgentAvatarPath } from "../shared/agent-avatars.ts";
import { AgentIcon, AgentMark, agentIconFor, agentMarkFor, markHasTile } from "./AgentMark.tsx";
import { CommentAuthorPictures, ProfilePicture } from "./ProfilePicture.tsx";
import { activityIdentity, pageActivity, progressPassages } from "./activity.ts";
import { presenceParticipants, type PresenceParticipant } from "./follow-mode-machine.ts";

export type { PresenceParticipant };

export type ActivityIdentityInput = {
  displayName?: string;
  driver?: string;
  agent?: string | null;
  [key: string]: unknown;
};
export type AgentProgressItem = {
  progress_id: string;
  message: string;
};
export type ActivityAgent = {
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
    targets?: ReadonlyArray<{ kind: string; block_id?: string }>;
  } | null;
  progress: AgentProgressItem[];
};
export type ActivityPeer = {
  id: string;
  displayName?: string;
  profile?: ActivityIdentityInput | null;
  selection?: { status?: string; kind?: string; block_id?: string } | null;
};
export type ActivityPassage = {
  index: number | string;
  quote: string;
  progress: { progress_id: string };
  [key: string]: unknown;
};
export type ActivitySession = import("./activity.ts").ActivitySessionLike & {
  watchPresence: (listener: () => void) => () => void;
  observeChange: (listener: () => void) => () => void;
  now: () => number;
};

const MAX_VISIBLE_AVATARS = 4;

function Identity({ identity }: { identity: ActivityIdentityInput }) {
  const { name, driver, delegated } = activityIdentity(identity);
  return (
    <div className="activity-identity">
      <strong>
        {delegated ? driver : name}
        {identity.agent ? ` · ${identity.agent}` : ""}
      </strong>
      {delegated && <span className="muted">on behalf of {name}</span>}
    </div>
  );
}

const PRESENCE_STATE: Record<string, string> = {
  reading: "Reading",
  active: "Editing",
  idle: "Idle",
};

/**
 * How many sessions the activity control counts, as its accessible name says.
 */
export const activitySessions = (count: number): string =>
  `${count} active ${count === 1 ? "session" : "sessions"}`;

/**
 * The agents and peers in this Page, repainted as presence arrives and as
 * leases age out. Passages and peer selections resolve while `resolveSelections`
 * is true (always on for live presence avatars / TOC projection).
 */
export function usePageActivity(
  session: ActivitySession,
  resolveSelections: boolean,
): {
  agents: ActivityAgent[];
  peers: ActivityPeer[];
  participants: PresenceParticipant[];
  count: number;
  passages: ActivityPassage[];
} {
  const [, update] = useState(0);
  useEffect(() => {
    const paint = () => update((value) => value + 1);
    const stopPresence = session.watchPresence(paint);
    const timer = setInterval(paint, 1000);
    return () => {
      stopPresence();
      clearInterval(timer);
    };
  }, [session]);
  useEffect(() => {
    return resolveSelections
      ? session.observeChange(() => update((value) => value + 1))
      : undefined;
  }, [session, resolveSelections]);

  const { agents, peers }: { agents: ActivityAgent[]; peers: ActivityPeer[] } = pageActivity(
    session,
    session.now(),
    { resolveSelections },
  );

  const passages: ActivityPassage[] = resolveSelections ? progressPassages(session) : [];
  const participants = presenceParticipants({ agents, peers, passages, doc: session.doc ?? null });
  return {
    agents,
    peers,
    participants,
    count: agents.length + peers.length,
    passages,
  };
}

/**
 * The activity heading and list, shared by the overflow popover and the phone menu's panel.
 */
export function ActivityList({
  agents,
  peers,
  participants,
  passages,
  followingKey,
  onToggleFollow,
  onReveal,
}: {
  agents: ActivityAgent[];
  peers: ActivityPeer[];
  participants?: readonly PresenceParticipant[];
  passages: ActivityPassage[];
  followingKey?: string | null;
  onToggleFollow?: (participant: PresenceParticipant) => void;
  onReveal?: (passage: ActivityPassage) => void;
}) {
  const byKey = new Map((participants ?? []).map((p) => [p.key, p]));

  return (
    <>
      <strong className="activity-heading">Page activity</strong>
      <ul>
        {agents.map((agent) => {
          const participant = byKey.get(`agent:${agent.key}`);
          const following = followingKey === `agent:${agent.key}`;
          return (
            <li key={`agent:${agent.key}`}>
              <div className="activity-row-head">
                <Identity identity={agent} />
                {onToggleFollow && participant && (
                  <button
                    type="button"
                    className={
                      following
                        ? "subtle-button activity-follow active"
                        : "subtle-button activity-follow"
                    }
                    aria-pressed={following}
                    onClick={() => onToggleFollow(participant)}
                  >
                    {following ? "Following" : "Follow"}
                  </button>
                )}
              </div>
              {agent.presence && <p className="muted">{PRESENCE_STATE[agent.presence.state]}</p>}
              {agent.progress.map((item) => (
                <div key={item.progress_id}>
                  <p>{item.message}</p>
                  {passages
                    .filter((passage) => passage.progress.progress_id === item.progress_id)
                    .map((passage) => (
                      <button
                        key={passage.index}
                        className="activity-passage"
                        onClick={() => onReveal?.(passage)}
                      >
                        <span>Show passage</span>
                        <q>{passage.quote}</q>
                      </button>
                    ))}
                </div>
              ))}
            </li>
          );
        })}
        {peers.map((peer) => {
          const participant = byKey.get(`peer:${peer.id}`);
          const following = followingKey === `peer:${peer.id}`;
          return (
            <li key={`peer:${peer.id}`}>
              <div className="activity-row-head">
                <Identity identity={peer.profile ?? { displayName: peer.displayName }} />
                {onToggleFollow && participant && (
                  <button
                    type="button"
                    className={
                      following
                        ? "subtle-button activity-follow active"
                        : "subtle-button activity-follow"
                    }
                    aria-pressed={following}
                    onClick={() => onToggleFollow(participant)}
                  >
                    {following ? "Following" : "Follow"}
                  </button>
                )}
              </div>
              <p className="muted">
                {peer.selection?.status === "attached"
                  ? peer.selection.kind === "selection"
                    ? "Text selected"
                    : "Cursor in this Page"
                  : "Selection in this Page"}
              </p>
            </li>
          );
        })}
      </ul>
    </>
  );
}

function PresenceAvatarButton({
  participant,
  following,
  picture,
  onToggleFollow,
}: {
  participant: PresenceParticipant;
  following: boolean;
  picture?: string | null;
  onToggleFollow?: (participant: PresenceParticipant) => void;
}) {
  const [failedAvatar, setFailedAvatar] = useState<string | null>(null);
  const rawAvatar =
    participant.kind === "agent" ? normalizeAgentAvatarPath(participant.avatar) : null;
  const avatar = rawAvatar && rawAvatar !== failedAvatar ? rawAvatar : null;
  const fallbackIcon = participant.kind === "agent" ? agentIconFor(participant.icon) : null;
  const fallbackMark =
    participant.kind === "agent" || participant.driver
      ? (agentMarkFor(participant.driver) ?? agentMarkFor(participant.agentName))
      : null;
  const icon = avatar ? null : fallbackIcon;
  const mark = avatar || icon ? null : fallbackMark;
  const isAgent = participant.kind === "agent" || fallbackMark !== null;
  const style = {
    "--peer-color": participant.color.background,
    "--peer-fg": participant.color.foreground,
  } as import("react").CSSProperties;
  const progressLine = participant.progress[0]?.message ?? null;
  const actionLabel = following
    ? `Stop following ${participant.name}`
    : `Follow ${participant.name} (${participant.status})`;

  const avatarFallback = fallbackIcon ? (
    <AgentIcon icon={fallbackIcon} size={13} />
  ) : fallbackMark ? (
    <AgentMark mark={fallbackMark} size={markHasTile(fallbackMark) ? 20 : 14} />
  ) : (
    <span className="presence-avatar-initials">{participant.initials}</span>
  );

  return (
    <button
      type="button"
      className={[
        "presence-avatar",
        avatar ? "is-agent-avatar" : icon ? "is-agent-icon" : isAgent ? "is-agent" : "",
        mark && markHasTile(mark) ? "has-own-tile" : "",
        following ? "is-following" : "",
      ]
        .filter(Boolean)
        .join(" ")}
      style={style}
      aria-label={actionLabel}
      aria-pressed={following}
      data-presence-key={participant.key}
      onClick={() => onToggleFollow?.(participant)}
    >
      {avatar ? (
        <ProfilePicture
          imageUrl={avatar}
          className="presence-avatar-img"
          fallback={avatarFallback}
          onError={() => setFailedAvatar(avatar)}
        />
      ) : icon ? (
        <AgentIcon icon={icon} size={13} />
      ) : mark ? (
        <AgentMark mark={mark} size={markHasTile(mark) ? 20 : 14} />
      ) : (
        <ProfilePicture
          imageUrl={picture}
          className="presence-avatar-img"
          fallback={<span className="presence-avatar-initials">{participant.initials}</span>}
        />
      )}
      <span className="presence-tooltip" role="tooltip">
        <span className="presence-tooltip-name">
          <span>{participant.name}</span>
          <span className="presence-tooltip-status">{participant.status}</span>
        </span>
        {participant.subtitle && (
          <span className="presence-tooltip-sub">{participant.subtitle}</span>
        )}
        {progressLine && <span className="presence-tooltip-sub">{progressLine}</span>}
        <span className="presence-tooltip-hint">
          {following ? "Click to stop following" : "Click to jump & follow"}
        </span>
      </span>
    </button>
  );
}

/**
 * Clickable presence avatar stack in the desktop Page header. Clicking any
 * avatar jumps to and follows that participant's live cursor or block target.
 */
export function PageActivity({
  session,
  disclosure,
  followingKey,
  onToggleFollow,
  onReveal,
}: {
  session: ActivitySession;
  disclosure?: import("react").Ref<HTMLDetailsElement>;
  followingKey?: string | null;
  onToggleFollow?: (participant: PresenceParticipant) => void;
  onReveal?: (passage: ActivityPassage) => void;
}) {
  const [overflowOpen, setOverflowOpen] = useState(false);
  const activity = usePageActivity(session, true);
  const pictures = useContext(CommentAuthorPictures);
  const { count, participants } = activity;

  useEffect(() => {
    if (!count) setOverflowOpen(false);
  }, [count]);

  if (!count) return null;

  const visible = participants.slice(0, MAX_VISIBLE_AVATARS);
  const overflowCount = participants.length - visible.length;
  const hasProgress = activity.agents.some((agent) => agent.progress.length > 0);
  const showDetailsTrigger = overflowCount > 0 || hasProgress;

  return (
    <div
      className="page-activity"
      role="group"
      aria-label={`Page activity, ${activitySessions(count)}`}
    >
      {visible.map((participant) => (
        <PresenceAvatarButton
          key={participant.key}
          participant={participant}
          following={followingKey === participant.key}
          picture={
            participant.principal && participant.kind === "peer"
              ? pictures?.get(participant.principal)
              : null
          }
          onToggleFollow={onToggleFollow}
        />
      ))}
      {showDetailsTrigger && (
        <details
          className="presence-overflow"
          ref={disclosure}
          open={overflowOpen}
          onToggle={(event) => setOverflowOpen(event.currentTarget.open)}
        >
          <summary
            className="presence-avatar presence-overflow-trigger"
            aria-label={
              overflowCount > 0
                ? `${overflowCount} more active ${overflowCount === 1 ? "participant" : "participants"}`
                : `Page activity details, ${activitySessions(count)}`
            }
            title="Show activity details"
          >
            {overflowCount > 0 ? `+${overflowCount}` : <ChevronDown size={13} aria-hidden="true" />}
          </summary>
          <div className="activity-popover">
            <ActivityList
              {...activity}
              followingKey={followingKey}
              onToggleFollow={onToggleFollow}
              onReveal={onReveal}
            />
          </div>
        </details>
      )}
    </div>
  );
}
