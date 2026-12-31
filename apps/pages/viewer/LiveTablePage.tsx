/**
 * A live table on its own page, `/t/<table_id>`: the rows in Sift, at the size
 * of the window, with the Pages it is on and what has been changed.
 */
import "./live-table-page.css";
import { useEffect, useRef, useState } from "react";
import { ArrowLeft, History, MoreHorizontal, X } from "lucide-react";
import { pageLinkPath, projectLinkPath } from "../shared/routes.ts";
import { DeleteTableDialog } from "./DeleteTableDialog.tsx";
import { Menu, MenuItem } from "./live-table-menu.tsx";
import { timeCell } from "./relative-time.ts";
import { useStore } from "./store.ts";
import {
  tableHistory,
  tablePlaces,
  undoTableEdit,
  type TableHistoryEntry,
  type TablePlace,
  type TablePlaces,
} from "./table-client.ts";
import { changeSummary, count } from "./table-change-summary.ts";
import { TableReplicas, type HeldTable, type TableProjection } from "./table-replicas.ts";
import { liveTableSources, type LiveTableSources } from "./table-source.ts";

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
  const [sources, setSources] = useState<LiveTableSources | null>(null);
  const [projection, setProjection] = useState<TableProjection>({ status: "pending" });
  useEffect(() => {
    const tables = new TableReplicas({ pageId: null });
    const table = tables.hold(tableId);
    setHeld(table);
    setSources(liveTableSources(tables));
    const following = table?.table$.subscribe(setProjection);
    return () => {
      following?.unsubscribe();
      tables.close();
    };
  }, [tableId]);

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
        {held && seq > 0 && <TableMenu tableId={tableId} held={held} title={title ?? ""} />}
      </div>
      {title !== undefined && <h1 className="live-table-page-title">{title}</h1>}
      <div className="live-table-page-body">
        {sources && <Rows key={tableId} tableId={tableId} tables={sources} />}
        {historyOpen && held && (
          <Changes tableId={tableId} held={held} seq={seq} onClose={() => setHistoryOpen(false)} />
        )}
      </div>
    </main>
  );
}

/** The rows, in the renderer a dataframe on a Page uses. */
function Rows({ tableId, tables }: { tableId: string; tables: LiveTableSources }) {
  const box = useRef<HTMLDivElement>(null);
  const [status, setStatus] = useState<string | null>("Loading table…");
  useEffect(() => {
    let mounted: { destroy(): void } | undefined;
    let current = true;
    // The document's styles hold Sift's colours. Without them it still draws.
    Promise.all([import("./sift-table.tsx"), import("./wordgard.css").catch(() => {})]).then(
      ([sift]) => {
        if (!current || !box.current) return;
        setStatus(null);
        mounted = sift.mount(box.current, {
          pageId: "",
          binding: { source_id: tableId },
          tables,
        });
      },
      () => current && setStatus("The table couldn't load. Reload to try again."),
    );
    return () => {
      current = false;
      mounted?.destroy();
    };
  }, [tableId, tables]);
  return (
    <section className="live-table-page-rows" aria-label="Rows">
      {status && <p role="status">{status}</p>}
      <div ref={box} className="live-table-page-canvas" />
    </section>
  );
}

/** What the owner can do to the whole table. The feed says when it is deleted. */
function TableMenu({ tableId, held, title }: { tableId: string; held: HeldTable; title: string }) {
  const { owner } = useStore(held.access$);
  const [deleting, setDeleting] = useState(false);
  const menu = useRef<HTMLDivElement>(null);
  if (!owner) return null;
  return (
    <div ref={menu}>
      <Menu
        label="Table options"
        className="subtle-button live-table-page-menu"
        icon={<MoreHorizontal size={16} aria-hidden="true" />}
      >
        <MenuItem onSelect={() => setDeleting(true)}>Delete table</MenuItem>
      </Menu>
      {deleting && (
        <DeleteTableDialog
          tableId={tableId}
          title={title}
          returnFocus={() => menu.current?.querySelector("button")}
          onClose={() => {
            setDeleting(false);
            held.wake();
          }}
        />
      )}
    </div>
  );
}

/** Where this table belongs, whose people can open and edit it, and the other Pages
 * that show it. Its owner sees them all. */
function Places({ tableId, held }: { tableId: string; held: HeldTable }) {
  const { canWrite } = useStore(held.access$);
  const [places, setPlaces] = useState<TablePlaces | null>(null);
  useEffect(() => {
    let current = true;
    tablePlaces(tableId).then(
      (next) => current && setPlaces(next),
      () => {
        // The rows' own place says so when the table can't be reached.
      },
    );
    return () => void (current = false);
  }, [tableId, canWrite]);
  if (!places) return null;
  const home = places.places.find((place) => place.home);
  const others = places.places.filter((place) => !place.home);
  return (
    <div className="live-table-places">
      {home && (
        <>
          <span>In</span>
          <ul>
            <Place place={home} />
          </ul>
        </>
      )}
      {others.length + places.hidden > 0 && (
        <>
          <span>Shown on</span>
          <ul>
            {others.map((place) => (
              <Place key={place.page_id} place={place} />
            ))}
            {places.hidden > 0 && (
              <li>
                {places.hidden}
                {others.length ? " more" : ""} {places.hidden === 1 ? "Page" : "Pages"}
              </li>
            )}
          </ul>
        </>
      )}
    </div>
  );
}

function Place({ place }: { place: TablePlace }) {
  if (place.title === null)
    return (
      <li>
        <span title={place.page_id}>
          A Page you can&apos;t open, added {new Date(place.placed_at).toLocaleDateString()}
        </span>
      </li>
    );
  const title = place.title || "Untitled";
  const href = place.project_id
    ? projectLinkPath({ project_id: place.project_id, title })
    : pageLinkPath({ page_id: place.page_id, title });
  return (
    <li>
      <a href={href}>{title}</a>
    </li>
  );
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
              <span>{changeSummary(entry)}</span>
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
                  aria-label={`Undo change ${entry.seq}: ${changeSummary(entry)}`}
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
