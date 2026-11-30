import { useEffect, useRef, useState } from "react";
import { pageLinkPath } from "../shared/routes.mjs";
import { ContainerDialog, useContainerDialog } from "./ContainerDialog.jsx";
import * as activity from "./comment-activity-machine.mjs";

export function CommentActivity({ tool, principal, projectId, onClose, returnFocus }) {
  // Keep only identifiers, local to the account and browser that opened the message.
  const readKey = principal && "pages.recent-comments.read." + principal;
  const [read, setRead] = useState(() => {
    try {
      const ids = readKey && JSON.parse(localStorage.getItem(readKey));
      return new Set(Array.isArray(ids) ? ids : []);
    } catch {
      return new Set();
    }
  });
  function markRead(id) {
    const next = new Set([...read, id].slice(-500));
    setRead(next);
    try {
      if (readKey) localStorage.setItem(readKey, JSON.stringify([...next]));
    } catch {}
  }
  const controller = useRef(null);
  useEffect(() => () => controller.current?.abort(), []);
  const [state, dispatch] = useContainerDialog(
    activity.initial,
    (effect, send) => {
      if (effect.type === "close") return onClose();
      const request = new AbortController();
      controller.current?.abort();
      controller.current = request;
      tool(
        "list_comment_activity",
        {
          ...(effect.cursor && { cursor: effect.cursor }),
          ...(projectId && { project_id: projectId }),
        },
        { signal: request.signal },
      ).then(
        (answer) => {
          if (!request.signal.aborted) send({ type: "loaded", answer });
        },
        () => {
          if (!request.signal.aborted) send({ type: "failed" });
        },
      );
    },
    activity,
  );
  const messages = state.pages
    .flatMap((page) =>
      (page.messages ?? []).map((message) => ({
        page,
        message,
        id: JSON.stringify([page.page_id, message.thread_id, message.message_id]),
      })),
    )
    .sort((a, b) => b.message.created_at.localeCompare(a.message.created_at));
  return (
    <ContainerDialog
      id="comment-activity-title"
      title="Recent comments"
      dispatch={dispatch}
      returnFocus={returnFocus}
      className="comment-activity"
    >
      <div className="comment-activity-results">
        {messages.map(({ page, message, id }) => (
          <a
            key={id}
            onClick={() => markRead(id)}
            href={pageLinkPath(page) + "?thread=" + encodeURIComponent(message.thread_id)}
          >
            <strong>{page.title || "Untitled"}</strong>
            <span>
              {read.has(id) ? "Read · " : ""}
              {message.author} ·{" "}
              <time dateTime={message.created_at}>
                {new Date(message.created_at).toLocaleString()}
              </time>
            </span>
            <span>{message.preview}</span>
          </a>
        ))}
        {state.name === "loading" && <p role="status">Loading comments…</p>}
        {state.name === "failed" && <p role="alert">Couldn’t load comments.</p>}
        {state.name === "ready" && !messages.length && (
          <p>No recent comments on the Pages checked.</p>
        )}
        {state.pages.some((page) => page.error === "unavailable") && (
          <p>Some Pages couldn’t be checked.</p>
        )}
      </div>
      <footer>
        {state.name === "failed" && (
          <button onClick={() => dispatch({ type: "retry" })}>Retry</button>
        )}
        {state.cursor && state.name === "ready" && (
          <button onClick={() => dispatch({ type: "more" })}>Check more Pages</button>
        )}
        {state.name === "ready" && (
          <button onClick={() => dispatch({ type: "refresh" })}>Refresh</button>
        )}
      </footer>
    </ContainerDialog>
  );
}
