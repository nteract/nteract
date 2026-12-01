import { useEffect, useRef } from "react";
import { Inbox as InboxIcon } from "lucide-react";
import { pageTitleSlug } from "../shared/routes.mjs";
import { InboxNext } from "./comment-inbox-next.mjs";
import { useStore } from "./store.mjs";

/** The tab's one InboxNext, made on first use, so the threads it took the
 * person to last across Pages. */
let shared = null;

/**
 * The Comments panel's "Next waiting thread" control, in the thread view's
 * header. Its own chunk: the shell loads it when the panel first shows a
 * thread while the Inbox count says threads wait (`waiting`, InboxCount's
 * number). It reads what comes next when the thread shows, after the panel's
 * read mark for it is on its way, and again when more threads come to wait.
 * It draws only while a row other than this thread waits, and pressing it
 * opens that row's Page with its thread through `open`, as an Inbox row does.
 */
export default function NextWaiting({
  call,
  onOtherAccount,
  open,
  principal,
  pageId,
  threadId,
  waiting,
}) {
  shared ??= new InboxNext({ call, onOtherAccount });
  const next = shared;
  const state = useStore(next.store);
  useEffect(() => {
    next.opener((id, { thread, title }) => open(id, { thread, slug: pageTitleSlug(title) }));
  });
  useEffect(() => next.bind(principal), [next, principal]);
  // The panel sends the read mark from its own effect, after this one.
  const timer = useRef(null);
  const ask = () => {
    clearTimeout(timer.current);
    timer.current = setTimeout(() => next.show(pageId, threadId));
  };
  useEffect(() => {
    ask();
    return () => clearTimeout(timer.current);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pageId, threadId]);
  const counted = useRef(waiting);
  useEffect(() => {
    if (waiting > counted.current) ask();
    counted.current = waiting;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [waiting]);
  useEffect(() => () => next.hide(), [next]);
  if (!state.next || state.page_id !== pageId || state.thread_id !== threadId) return null;
  return (
    <button
      type="button"
      className="subtle-button comments-next"
      aria-label={`Next waiting thread, ${waiting} waiting`}
      title="Next waiting thread"
      onClick={() => next.press()}
    >
      <InboxIcon size={16} aria-hidden="true" />
      <span className="comments-filter-count">{waiting}</span>
    </button>
  );
}
