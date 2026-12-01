// The avatar and the ticking clock every comment byline shares, the panel's
// and the inbox's. It imports no editor code, so the inbox chunk, which
// /inbox loads from the shell, stays free of it.
import { useContext, useEffect, useState } from "react";
import { AgentMark, agentMarkFor, markHasTile, modelMarkFor } from "./AgentMark.jsx";
import { CommentAuthorPictures, ProfilePicture, ViewerProfile } from "./ProfilePicture.jsx";
import { attribution, modelNote } from "./comment-thread-display.mjs";

/** The current time, refreshed each minute so relative times stay honest. */
export function useNow(intervalMs = 60_000) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(timer);
  }, [intervalMs]);
  return now;
}

/** The corner badge on an agent's avatar: the mark of the model it reported,
 * or the person's initial when the model is unknown or its mark is already
 * the avatar (Claude Code on a Claude model). The byline's "for Kyle" names
 * the person either way. */
function AvatarBadge({ who, mark }) {
  const model = modelMarkFor(who.model);
  if (model && model !== mark)
    return (
      <span className="comment-avatar-badge comment-avatar-badge-mark">
        <AgentMark mark={model} size={9} />
      </span>
    );
  return <span className="comment-avatar-badge">{who.personInitials.slice(0, 1)}</span>;
}

export function Avatar({ author, size = 24 }) {
  const viewer = useContext(ViewerProfile);
  const pictures = useContext(CommentAuthorPictures);
  const picture =
    author?.principal === viewer?.principal ? viewer?.picture : pictures?.get(author?.principal);
  const who = attribution(author);
  const mark = who.agent ? agentMarkFor(author?.driver) : null;
  const title = [who.label, modelNote(who)].filter(Boolean).join("\n");
  if (mark)
    return (
      <span
        className={
          "comment-avatar comment-avatar-agent comment-avatar-mark" +
          (markHasTile(mark) ? " comment-avatar-own-tile" : "")
        }
        style={{ "--avatar-size": `${size}px` }}
        title={title}
        aria-hidden="true"
      >
        <AgentMark mark={mark} size={Math.round(size * (markHasTile(mark) ? 1 : 0.62))} />
        <AvatarBadge who={who} mark={mark} />
      </span>
    );
  return (
    <span
      className={"comment-avatar" + (who.agent ? " comment-avatar-agent" : "")}
      style={{
        "--avatar-size": `${size}px`,
        "--avatar-color": who.color,
        "--avatar-foreground": who.foreground,
      }}
      title={title}
      aria-hidden="true"
    >
      {!who.agent && author?.principal && picture ? (
        <ProfilePicture
          imageUrl={picture}
          className="comment-avatar-picture"
          fallback={who.initials}
        />
      ) : (
        who.initials
      )}
      {who.agent && <AvatarBadge who={who} mark={null} />}
    </span>
  );
}
