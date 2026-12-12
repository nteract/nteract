// The avatar and the ticking clock every comment byline shares, the panel's
// and the inbox's. It imports no editor code, so the inbox chunk, which
// /inbox loads from the shell, stays free of it.
import { useContext, useEffect, useState } from "react";
import {
  AgentIcon,
  AgentMark,
  agentIconFor,
  agentMarkFor,
  markHasTile,
  modelMarkFor,
} from "./AgentMark.tsx";
import { CommentAuthorPictures, ProfilePicture, ViewerProfile } from "./ProfilePicture.tsx";
import { attribution, modelNote } from "./comment-thread-display.ts";

export type CommentAuthor = {
  principal?: string;
  displayName?: string;
  driver?: string;
  actor?: { id?: string } | null;
  agent?: { name?: string; model?: string; id?: string; icon?: string } | null;
};
export type CommentAttribution = {
  agent: boolean;
  name: string;
  person: string;
  onBehalfOf: string | null;
  via: string | null;
  model: string | null;
  icon: string | null;
  label: string;
  initials: string;
  personInitials: string;
  color: string;
  foreground: string;
  key: string;
};
export type AvatarStyle = import("react").CSSProperties &
  Record<string, string | number | undefined>;

/**
 * The current time, refreshed each minute so relative times stay honest.
 */
export function useNow(intervalMs: number = 60_000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(timer);
  }, [intervalMs]);
  return now;
}

/**
 * The corner badge on an agent's avatar: the mark of the model it reported,
 * or the person's initial when the model is unknown or its mark is already
 * the avatar (Claude Code on a Claude model). The byline's "for Kyle" names
 * the person either way.
 */
function AvatarBadge({
  who,
  mark,
  driverMark = null,
}: {
  who: CommentAttribution;
  mark: string | null;
  driverMark?: string | null;
}) {
  const model = modelMarkFor(who.model);
  if (model && model !== mark)
    return (
      <span className="comment-avatar-badge comment-avatar-badge-mark">
        <AgentMark mark={model} size={9} />
      </span>
    );
  if (driverMark && driverMark !== mark)
    return (
      <span className="comment-avatar-badge comment-avatar-badge-mark">
        <AgentMark mark={driverMark} size={9} />
      </span>
    );
  return <span className="comment-avatar-badge">{who.personInitials.slice(0, 1)}</span>;
}

export function Avatar({ author, size = 24 }: { author?: CommentAuthor | null; size?: number }) {
  const viewer = useContext(ViewerProfile);
  const pictures = useContext(CommentAuthorPictures);
  const picture =
    author?.principal === viewer?.principal
      ? viewer?.picture
      : author?.principal
        ? pictures?.get(author.principal)
        : undefined;

  const who: CommentAttribution = attribution(author);
  const icon = who.agent ? agentIconFor(who.icon) : null;
  const driverMark = who.agent ? agentMarkFor(author?.driver) : null;
  const mark = icon ? null : driverMark;
  const title = [who.label, modelNote(who)].filter(Boolean).join("\n");
  if (mark) {
    const style: AvatarStyle = { "--avatar-size": `${size}px` };
    return (
      <span
        className={
          "comment-avatar comment-avatar-agent comment-avatar-mark" +
          (markHasTile(mark) ? " comment-avatar-own-tile" : "")
        }
        style={style}
        title={title}
        aria-hidden="true"
      >
        <AgentMark mark={mark} size={Math.round(size * (markHasTile(mark) ? 1 : 0.62))} />
        <AvatarBadge who={who} mark={mark} />
      </span>
    );
  }

  const style: AvatarStyle = {
    "--avatar-size": `${size}px`,
    "--avatar-color": who.color,
    "--avatar-foreground": who.foreground,
  };
  return (
    <span
      className={"comment-avatar" + (who.agent ? " comment-avatar-agent" : "")}
      style={style}
      title={title}
      aria-hidden="true"
    >
      {icon ? (
        <AgentIcon icon={icon} size={Math.round(size * 0.6)} />
      ) : !who.agent && author?.principal && picture ? (
        <ProfilePicture
          imageUrl={picture}
          className="comment-avatar-picture"
          fallback={who.initials}
        />
      ) : (
        who.initials
      )}
      {who.agent && <AvatarBadge who={who} mark={null} driverMark={icon ? driverMark : null} />}
    </span>
  );
}
