// @ts-check
import { useEffect, useRef } from "react";
import { Inbox as InboxIcon } from "lucide-react";
import { pageTitleSlug } from "../shared/routes.mjs";
import { reloadGate } from "./build-freshness.mjs";
import { InboxNext } from "./comment-inbox-next.mjs";
import { useStore } from "./store.mjs";

/**
 * @typedef {{
 *   name: string;
 *   principal: string | null;
 *   waiting?: number;
 * }} InboxCountSnapshot
 * @typedef {{
 *   store: import("./store.mjs").ReadableStore<InboxCountSnapshot>;
 *   refresh: () => void;
 * }} InboxCountLike
 * @typedef {{
 *   call: (operation: string, args: Record<string, unknown>, options?: { signal?: AbortSignal }) => Promise<unknown>;
 *   onOtherAccount?: () => void;
 *   open: (pageId: string, options: { thread?: string; slug?: string | null }) => void;
 *   count: InboxCountLike;
 *   pageId: string;
 *   threadId: string;
 * }} NextWaitingProps
 */

/** The tab's one InboxNext, made on first use, so the threads it took the
 * person to last across Pages.
 * @type {InboxNext | null} */
let shared = null;

/**
 * The Comments panel's "Next waiting thread" control, in the thread view's
 * header while the panel is open. Its own chunk: the shell loads it when the
 * panel first shows a thread while the Inbox count (`count`, the shell's
 * InboxCount) says threads wait or doesn't know yet. An unknown count is read
 * once when the control mounts: a Page opened in a fresh tab has no library
 * to read it, and a read-only credential sends no mark whose answer would.
 *
 * While threads wait, it reads what comes next when the thread shows, after
 * the panel's read mark for it is on its way, and again when more threads
 * come to wait. It draws only while a row other than this thread waits, and
 * pressing it opens that row's Page with its thread through `open`, as an
 * Inbox row does. The press says whether an unsent comment draft is on the
 * Page (the reload gate's drafts), so leaving it for another Page asks first.
 * Another account signing in starts over: nothing of the last account's shows,
 * and the list is read again for the thread on screen.
 * @param {NextWaitingProps} props
 */
export default function NextWaiting({ call, onOtherAccount, open, count, pageId, threadId }) {
  shared ??= new InboxNext({ call, onOtherAccount });
  const next = shared;
  const state = useStore(next.store);
  const counted = useStore(count.store);
  const waiting = counted.name === "counted" ? (counted.waiting ?? 0) : 0;
  useEffect(() => {
    next.opener(
      /**
       * @param {string} id
       * @param {{ thread?: string; title?: string }} target
       */
      (id, { thread, title }) => open(id, { thread, slug: pageTitleSlug(title) }),
    );
  });
  useEffect(() => next.bind(counted.principal), [next, counted.principal]);
  useEffect(() => {
    if (counted.name === "unknown") count.refresh();
    // Once per mount and account: no number yet is not a reason to ask again.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [count, counted.principal]);
  // The panel sends the read mark from its own effect, after this one.
  /** @type {import("react").MutableRefObject<ReturnType<typeof setTimeout> | undefined>} */
  const timer = useRef(undefined);
  const ask = () => {
    clearTimeout(timer.current);
    timer.current = setTimeout(() => next.show(pageId, threadId));
  };
  const asked = useRef(0);
  const account = useRef(counted.principal);
  useEffect(() => {
    if (asked.current > 0) ask();
    return () => clearTimeout(timer.current);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pageId, threadId]);
  useEffect(() => {
    // Another account starts over: its count is new, however it compares
    // with the last account's.
    if (account.current !== counted.principal) {
      account.current = counted.principal;
      asked.current = 0;
    }
    const rose = waiting > asked.current;
    asked.current = waiting;
    if (rose) ask();
    else if (waiting === 0) {
      clearTimeout(timer.current);
      next.hide();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [waiting, counted.principal]);
  useEffect(() => () => next.hide(), [next]);
  // The row on offer is this account's, for the thread on screen.
  if (
    !waiting ||
    !state.next ||
    state.principal !== counted.principal ||
    state.page_id !== pageId ||
    state.thread_id !== threadId
  )
    return null;
  return (
    <button
      type="button"
      className="subtle-button comments-next"
      aria-label={`Next waiting thread, ${waiting} waiting`}
      title="Next waiting thread"
      onClick={() => next.press(reloadGate.hasDrafts())}
    >
      <InboxIcon size={16} aria-hidden="true" />
      <span className="comments-filter-count">{waiting}</span>
    </button>
  );
}
