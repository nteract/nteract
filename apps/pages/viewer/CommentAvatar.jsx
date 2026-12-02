// @ts-check
// The avatar and the ticking clock every comment byline shares, the panel's
// and the inbox's. It imports no editor code, so the inbox chunk, which
// /inbox loads from the shell, stays free of it.
import { useContext, useEffect, useState } from "react";
import { AgentMark, agentMarkFor, markHasTile, modelMarkFor } from "./AgentMark.jsx";
import { CommentAuthorPictures, ProfilePicture, ViewerProfile } from "./ProfilePicture.jsx";
import { attribution, modelNote } from "./comment-thread-display.mjs";

/**
 * @typedef {{
 *   principal?: string;
 *   displayName?: string;
 *   driver?: string;
 *   agent?: { name?: string; model?: string; id?: string } | null;
 * }} CommentAuthor
 * @typedef {{
 *   agent: boolean;
 *   name: string;
 *   person: string;
 *   onBehalfOf: string | null;
 *   via: string | null;
 *   model: string | null;
 *   label: string;
 *   initials: string;
 *   personInitials: string;
 *   color: string;
 *   foreground: string;
 *   key: string;
 * }} CommentAttribution
 * @typedef {import("react").CSSProperties & Record<string, string | number | undefined>} AvatarStyle
 */

/** The current time, refreshed each minute so relative times stay honest.
 * @param {number} [intervalMs]
 * @returns {number} */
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
 * the person either way.
 * @param {{ who: CommentAttribution; mark: string | null }} props */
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

/** @param {{ author?: CommentAuthor | null; size?: number }} props */
export function Avatar({ author, size = 24 }) {
  const viewer = useContext(ViewerProfile);
  const pictures = useContext(CommentAuthorPictures);
  const picture =
    author?.principal === viewer?.principal
      ? viewer?.picture
      : author?.principal
        ? pictures?.get(author.principal)
        : undefined;
  /** @type {CommentAttribution} */
  const who = attribution(author);
  const mark = who.agent ? agentMarkFor(author?.driver) : null;
  const title = [who.label, modelNote(who)].filter(Boolean).join("\n");
  if (mark) {
    /** @type {AvatarStyle} */
    const style = { "--avatar-size": `${size}px` };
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
  /** @type {AvatarStyle} */
  const style = {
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
