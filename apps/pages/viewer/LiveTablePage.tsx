/**
 * A live table on its own page, `/t/<table_id>`: the grid a Page embeds, at the
 * size of the window, with the Pages it is on and what has been changed. It
 * loads with the editor chunk, which holds the grid.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { ArrowLeft, History, Trash2, X } from "lucide-react";
import { pageLinkPath, projectLinkPath } from "../shared/routes.ts";
import { DeleteTableDialog } from "./DeleteTableDialog.tsx";
import { LiveTableView } from "./live-table.tsx";
import { timeCell } from "./relative-time.ts";
import { Store, useStore } from "./store.ts";
import {
  placeTable,
  tableHistory,
  tablePlaces,
  undoTableEdit,
  type TableHistoryEntry,
  type TablePlace,
  type TablePlaces,
} from "./table-client.ts";
import { TableReplicas, type HeldTable, type TableProjection } from "./table-replicas.ts";

const ALWAYS = new Store(true);

export function LiveTablePage({
  tableId,
  onHome,
  onTitle,
}: {
  tableId: string;
  onHome: (event: import("react").MouseEvent<HTMLAnchorElement>) => void;
  onTitle: (title: string | undefined) => void;
}) {
  const [held, setHeld] = useState<HeldTable | null>(null);
  const [projection, setProjection] = useState<TableProjection>({ status: "pending" });
  useEffect(() => {
    const tables = new TableReplicas({ pageId: null });
    const table = tables.hold(tableId);
    setHeld(table);
    const following = table?.table$.subscribe(setProjection);
    const leave = (event: BeforeUnloadEvent) => {
      if (tables.unsaved) event.preventDefault();
    };
    window.addEventListener("beforeunload", leave);
    return () => {
      window.removeEventListener("beforeunload", leave);
      following?.unsubscribe();
      tables.close();
    };
  }, [tableId]);

  // A list doesn't load the document's styles. Without them the table still works.
  const [styled, setStyled] = useState(false);
  useEffect(() => {
    let current = true;
    const ready = () => current && setStyled(true);
    import("./wordgard.css").then(ready, ready);
    return () => void (current = false);
  }, []);

  const title = projection.status === "ready" ? projection.table.title : undefined;
  useEffect(() => {
    onTitle(title);
    return () => onTitle(undefined);
  }, [title]);
  const [historyOpen, setHistoryOpen] = useState(false);
  const seq = projection.status === "ready" ? projection.table.seq : 0;

  return (
    <main className="live-table-page">
      <div className="live-table-page-bar">
        <a href="/" className="index-back-link" onClick={onHome}>
          <ArrowLeft size={15} aria-hidden="true" /> Home
        </a>
        {held && seq > 0 && <Places tableId={tableId} held={held} />}
        {seq > 0 && (
          <button
            type="button"
            className="subtle-button live-table-history-toggle"
            aria-expanded={historyOpen}
            onClick={() => setHistoryOpen((open) => !open)}
          >
            <History size={15} aria-hidden="true" /> History
          </button>
        )}
        {held && seq > 0 && <DeleteTable tableId={tableId} held={held} title={title ?? ""} />}
      </div>
      <div className="live-table-page-body">
        {/* The grid takes its look from the document styles, as PagePreview does. */}
        <div className="wordgard-document">
          <div className="preview-content">
            <section className="wordgard-live-table">
              {held && styled ? (
                <LiveTableView
                  key={tableId}
                  projection={projection}
                  held={held}
                  pageId=""
                  tableId={tableId}
                  editable$={ALWAYS}
                  full
                />
              ) : (
                <p className="live-table-status" role="status">
                  Loading table…
                </p>
              )}
            </section>
          </div>
        </div>
        {historyOpen && held && (
          <Changes tableId={tableId} held={held} seq={seq} onClose={() => setHistoryOpen(false)} />
        )}
      </div>
    </main>
  );
}

/** The owner's way to delete the table for good. The feed says when it is gone. */
function DeleteTable({
  tableId,
  held,
  title,
}: {
  tableId: string;
  held: HeldTable;
  title: string;
}) {
  const { canShare } = useStore(held.access$);
  const [open, setOpen] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  if (!canShare) return null;
  return (
    <>
      <button
        ref={button}
        type="button"
        className="subtle-button live-table-delete"
        onClick={() => setOpen(true)}
      >
        <Trash2 size={15} aria-hidden="true" /> Delete table
      </button>
      {open && (
        <DeleteTableDialog
          tableId={tableId}
          title={title}
          returnFocus={() => button.current}
          onClose={() => {
            setOpen(false);
            held.wake();
          }}
        />
      )}
    </>
  );
}

/** The Pages this table is on. Each one's people can open the table. Its owner
 * sees them all, and can take it off any but the last. */
function Places({ tableId, held }: { tableId: string; held: HeldTable }) {
  const { canShare } = useStore(held.access$);
  const [places, setPlaces] = useState<TablePlaces | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const load = useCallback(
    () =>
      tablePlaces(tableId).then(setPlaces, () => {
        // The grid says so when the table can't be reached.
      }),
    [tableId],
  );
  useEffect(() => void load(), [load, canShare]);
  const remove = async (place: TablePlace) => {
    setProblem(null);
    try {
      await placeTable(tableId, place.page_id, true);
      await load();
    } catch (error) {
      setProblem((error as Error).message);
    }
  };
  if (!places) return null;
  return (
    <div className="live-table-places">
      <span>Shared with</span>
      <ul>
        {places.places.map((place) => {
          const title = place.title === null ? `a Page you can't open` : place.title || "Untitled";
          return (
            <li key={place.page_id}>
              {place.title === null ? (
                <span title={place.page_id}>
                  A Page you can&apos;t open, added {new Date(place.placed_at).toLocaleDateString()}
                </span>
              ) : (
                <a
                  href={
                    place.project_id
                      ? projectLinkPath({ project_id: place.project_id, title })
                      : pageLinkPath({ page_id: place.page_id, title })
                  }
                >
                  {title}
                </a>
              )}
              {places.can_share && places.places.length > 1 && (
                <button
                  type="button"
                  aria-label={`Stop sharing with ${title}`}
                  title={`Stop sharing with ${title}`}
                  onClick={() => void remove(place)}
                >
                  <X size={12} aria-hidden="true" />
                </button>
              )}
            </li>
          );
        })}
        {places.hidden > 0 && (
          <li>
            {places.hidden} {places.hidden === 1 ? "Page" : "Pages"} you can&apos;t open
          </li>
        )}
      </ul>
      {problem && <span role="alert">{problem}</span>}
    </div>
  );
}

const count = (n: number, one: string) => `${n.toLocaleString()} ${one}${n === 1 ? "" : "s"}`;
function summary({ seq, counts, undoes }: TableHistoryEntry): string {
  if (undoes !== null) return `Undid change ${undoes}`;
  if (seq === 1) return `Made the table with ${count(counts.inserted, "row")}`;
  const parts = [
    counts.inserted && `added ${count(counts.inserted, "row")}`,
    counts.updated && `changed ${count(counts.updated, "row")}`,
    counts.deleted && `deleted ${count(counts.deleted, "row")}`,
  ].filter(Boolean);
  const text = parts.length ? parts.join(", ") : "changed columns or the title";
  return text[0].toUpperCase() + text.slice(1);
}

function Changes({
  tableId,
  held,
  seq,
  onClose,
}: {
  tableId: string;
  held: HeldTable;
  seq: number;
  onClose: () => void;
}) {
  const { canWrite } = useStore(held.access$);
  const [entries, setEntries] = useState<TableHistoryEntry[] | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let current = true;
    tableHistory(tableId).then(
      ({ history }) => current && setEntries(history),
      (error: Error) => current && setNote(error.message),
    );
    return () => void (current = false);
  }, [tableId, seq]);
  const undo = async (entry: TableHistoryEntry) => {
    setBusy(true);
    setNote(null);
    try {
      const { changed, kept } = await undoTableEdit(tableId, entry.seq);
      if (!changed) setNote("Everything in that change has been changed since, so nothing moved.");
      else if (kept)
        setNote(
          `${count(kept, "value")} changed since then stayed as ${kept === 1 ? "it is" : "they are"}.`,
        );
    } catch (error) {
      setNote((error as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const now = Date.now();
  return (
    <aside className="live-table-history" aria-label="History">
      <header>
        <h2>History</h2>
        <button
          type="button"
          className="subtle-button"
          aria-label="Close history"
          onClick={onClose}
        >
          <X size={15} aria-hidden="true" />
        </button>
      </header>
      {note && (
        <p role="status" className="live-table-history-note">
          {note}
        </p>
      )}
      {!entries && !note && <p role="status">Loading…</p>}
      <ol>
        {entries?.map((entry) => {
          const time = timeCell(entry.at, now);
          const who = entry.actor.name ?? "Someone";
          return (
            <li key={entry.seq} data-seq={entry.seq}>
              <span>{summary(entry)}</span>
              <span className="live-table-history-who">
                {entry.actor.agent ? `${entry.actor.agent} for ${who}` : who} ·{" "}
                <time dateTime={time.dateTime ?? undefined} title={time.spoken}>
                  {time.label}
                </time>
              </span>
              {canWrite && entry.seq > 1 && (
                <button
                  type="button"
                  className="subtle-button"
                  disabled={busy}
                  aria-label={`Undo change ${entry.seq}: ${summary(entry)}`}
                  onClick={() => void undo(entry)}
                >
                  Undo
                </button>
              )}
            </li>
          );
        })}
      </ol>
    </aside>
  );
}
