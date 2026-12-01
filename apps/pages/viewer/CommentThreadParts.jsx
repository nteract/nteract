// The pieces every comments layout shares: avatars, the author line, the
// anchor chip, a message body and runs of replies. Display only.
import { ListChecks, Table, Text, Unlink } from "lucide-react";
import { CommentContent } from "./CommentRichText.jsx";
import { Avatar, useNow } from "./CommentAvatar.jsx";
import {
  attribution,
  bylineParts,
  fullTime,
  messageRuns,
  modelLabel,
  modelNote,
  relativeTime,
} from "./comment-thread-display.mjs";

export { Avatar, useNow };

/** Name, "via Kilo for Kyle" when an agent wrote it, and when. The full
 * attribution, the model the client reported and the exact time are the
 * tooltip. Agent and model are client assertions, drawn as text. */
export function MessageAuthor({ message, now }) {
  const who = attribution(message.author);
  const byline = bylineParts(who);
  const time = message.createdAt ? fullTime(message.createdAt) : "";
  const title = [time ? `${who.label} · ${time}` : who.label, modelNote(who)]
    .filter(Boolean)
    .join("\n");
  return (
    <div className="message-author" title={title}>
      <strong>{byline.name}</strong>
      {byline.via && <span className="comment-delegate">{byline.via}</span>}
      {byline.onBehalf && (
        <span className="comment-delegate" aria-label={`on behalf of ${who.person}`}>
          {byline.onBehalf}
        </span>
      )}
      {modelLabel(who) && <span className="muted comment-model">{modelLabel(who)}</span>}
      {message.createdAt && (
        <time className="muted comment-time" dateTime={message.createdAt}>
          {relativeTime(message.createdAt, now)}
        </time>
      )}
    </div>
  );
}

const BLOCK_ICONS = { Table, Checklist: ListChecks };

/** Where the thread points. A button when it can scroll the Page there. */
export function AnchorChip({ anchor, onReveal, className = "" }) {
  if (anchor.kind === "selection")
    return (
      <button
        type="button"
        className={"quote anchor-chip anchor-selection " + className}
        onClick={onReveal}
        title="Show passage"
      >
        <span className="anchor-chip-text">{anchor.text}</span>
      </button>
    );
  if (anchor.kind === "block") {
    const Icon = BLOCK_ICONS[anchor.label.split(" · ")[0]] ?? Text;
    return (
      <button
        type="button"
        className={"quote anchor-chip anchor-block " + className}
        onClick={onReveal}
        title="Show block"
      >
        <Icon size={13} aria-hidden="true" />
        <span className="anchor-chip-text">{anchor.label}</span>
      </button>
    );
  }
  return (
    <div className={"anchor-chip anchor-detached " + className}>
      <Unlink size={13} aria-hidden="true" />
      <span className="thread-detached">Passage removed</span>
      {anchor.blockSurvives && (
        <button type="button" className="anchor-chip-action" onClick={onReveal}>
          Go to block
        </button>
      )}
    </div>
  );
}

/** One message with its avatar column. `continued` hides the avatar and
 * author line for a message in the same author's run. */
export function Message({ message, source, now, continued = false, editFor }) {
  const who = attribution(message.author);
  return (
    <div
      className={"message" + (continued ? " message-continued" : "")}
      style={{ "--author-color": who.color }}
    >
      <div className="message-gutter">
        {continued ? (
          message.createdAt && (
            <time className="message-gutter-time" dateTime={message.createdAt}>
              {fullTime(message.createdAt).split(", ").at(-1)}
            </time>
          )
        ) : (
          <Avatar author={message.author} />
        )}
      </div>
      <div className="message-main">
        {!continued && <MessageAuthor message={message} now={now} />}

        <div className="message-body">
          <CommentContent message={message} source={source} />
        </div>
        {editFor?.(message, source)}
      </div>
    </div>
  );
}

/** Messages grouped into same-author runs, joined by a thin line in each
 * author's color. `sourceOf(message)` gives each message's stored source. */
export function MessageRuns({ messages, sourceOf, now, editFor }) {
  const runs = messageRuns(messages);
  return runs.map((run, index) => (
    <div
      className="message-run"
      key={run.messages[0].id}
      data-last={index === runs.length - 1 || undefined}
      style={{ "--author-color": attribution(run.author).color }}
    >
      {run.messages.map((message, position) => (
        <Message
          key={message.id}
          message={message}
          source={sourceOf(message)}
          now={now}
          continued={position > 0}
          editFor={editFor}
        />
      ))}
    </div>
  ));
}
