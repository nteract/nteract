import { useEffect, useRef, useState } from "react";
import { pageLinkPath } from "../shared/routes.mjs";
import { ContainerDialog, useContainerDialog } from "./ContainerDialog.jsx";
import { recentComments } from "./comment-activity-seen.mjs";
import * as activity from "./comment-activity-machine.mjs";

export function CommentActivity({ tool, principal, projectId, access, onClose, returnFocus }) {
  const [visible, setVisible] = useState(50);
  const controller = useRef(null);
  useEffect(() => () => controller.current?.abort(), []);
  const [state, dispatch] = useContainerDialog(
    activity.initial,
    (effect, send) => {
      if (effect.type === "close") return onClose();
      const request = new AbortController();
      controller.current?.abort();
      controller.current = request;
      recentComments(
        tool,
        {
          ...(effect.cursor && { cursor: effect.cursor }),
          ...(projectId && { project_id: projectId }),
          ...(access && { access }),
        },
        principal,
        request.signal,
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
        {messages.slice(0, visible).map(({ page, message, id }) => (
          <a
            key={id}
            href={pageLinkPath(page) + "?thread=" + encodeURIComponent(message.thread_id)}
          >
            <strong>{page.title || "Untitled"}</strong>
            <span>
              {message.fresh && (
                <strong title="New since this browser last checked this Page">New · </strong>
              )}
              {message.author} ·{" "}
              <time dateTime={message.created_at}>
                {new Date(message.created_at).toLocaleString()}
              </time>
            </span>
            <span>{message.preview}</span>
          </a>
        ))}
        {messages.length > visible && (
          <button onClick={() => setVisible(visible + 50)}>Show more messages</button>
        )}
        {state.name === "loading" && <p role="status">Checking Pages…</p>}
        {!!state.pages.length && (
          <p>
            {state.pages.length} {state.pages.length === 1 ? "Page" : "Pages"} checked
          </p>
        )}
        {state.pages.some((page) => page.omitted_messages) && (
          <p>Showing the latest eight messages per Page. Open a thread to see its conversation.</p>
        )}
        {state.name === "failed" && <p role="alert">Couldn’t load comments.</p>}
        {state.name === "ready" && !messages.length && (
          <p>No recent comments on the Pages checked.</p>
        )}
        {state.pages.some((page) => page.error && page.error !== "inaccessible") && (
          <p>Some Pages couldn’t be checked.</p>
        )}
      </div>
      <footer>
        {state.name === "failed" && (
          <button onClick={() => dispatch({ type: "retry" })}>Retry</button>
        )}
        {state.name !== "loading" && (
          <button onClick={() => dispatch({ type: "refresh" })}>Refresh</button>
        )}
      </footer>
    </ContainerDialog>
  );
}
