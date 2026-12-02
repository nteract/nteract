// @ts-check
import { useEffect, useMemo, useState } from "react";
import { Database } from "lucide-react";
import { SourceIcon } from "./SourceIcon.jsx";
import { useStore } from "./store.mjs";
import { sourceLine, sourceLineClock } from "./source-line.mjs";

/**
 * @typedef {{ label: string; dateTime: string | null; exact: string }} SourceTimeModel
 * @typedef {{
 *   id: string;
 *   name: string;
 *   mediaType: string;
 *   action: string;
 *   time: SourceTimeModel;
 * }} SourceLineEntry
 * @typedef {{
 *   count: number;
 *   entries: SourceLineEntry[];
 *   newest: SourceLineEntry;
 *   oldest: SourceLineEntry;
 * }} SourceLineModel
 * @typedef {(id: string | null, target: HTMLButtonElement) => void} SourcesOpenHandler
 * @typedef {{
 *   value: SourceLineModel | null;
 *   onOpen?: SourcesOpenHandler;
 *   open?: boolean;
 * }} SourcesLineViewProps
 * @typedef {{
 *   session: {
 *     pageSources: import("./page-source-store.mjs").PageSourceStore;
 *     sources: { demand: () => () => void };
 *   };
 *   onOpen?: SourcesOpenHandler;
 *   open?: boolean;
 * }} SourcesLineProps
 */

/** @param {{ source: Pick<SourceLineEntry, "time" | "action"> }} props */
function SourceTime({ source }) {
  const { time, action } = source;
  const exact = `${action === "added" ? "Added" : "Refreshed"} ${time.exact}`;
  return (
    <time dateTime={time.dateTime ?? undefined} title={exact} aria-label={time.exact}>
      {time.label}
    </time>
  );
}

/**
 * @param {{
 *   id: string | null;
 *   title?: string;
 *   onOpen?: SourcesOpenHandler;
 *   open: boolean;
 *   children: import("react").ReactNode;
 * }} props
 */
function SourceName({ id, title, onOpen, open, children }) {
  if (!onOpen) {
    return (
      <span className="sources-line-name" title={title}>
        {children}
      </span>
    );
  }
  return (
    <button
      type="button"
      className="sources-line-name"
      title={title}
      aria-expanded={open}
      aria-controls="page-sources"
      onClick={(event) => onOpen(id, event.currentTarget)}
    >
      {children}
    </button>
  );
}

/** Read-only metadata, outside the document's editable/commentable body.
 * @param {SourcesLineViewProps} props */
export function SourcesLineView({ value, onOpen, open = false }) {
  if (!value) return null;
  return (
    <div className="sources-line" role="group" aria-label="Sources" data-source-count={value.count}>
      {value.entries.length > 0 && (
        <ul className="sources-line-entries">
          {value.entries.map((source) => (
            <li key={source.id} className="sources-line-entry">
              <SourceName id={source.id} title={source.name} onOpen={onOpen} open={open}>
                <SourceIcon mediaType={source.mediaType} size={13} strokeWidth={1.5} />
                <span>{source.name}</span>
              </SourceName>
              <span aria-hidden="true">·</span>
              <span className="sources-line-age">
                {source.action} <SourceTime source={source} />
              </span>
            </li>
          ))}
        </ul>
      )}
      {value.count >= 3 && (
        <div className="sources-line-summary">
          <SourceName id={null} onOpen={onOpen} open={open}>
            <Database size={13} strokeWidth={1.5} aria-hidden="true" />
            <span>{value.count} sources</span>
          </SourceName>
          <span>
            · newest <SourceTime source={value.newest} />
          </span>
          <span>
            · oldest <SourceTime source={value.oldest} />
          </span>
        </div>
      )}
    </div>
  );
}

/** @param {SourcesLineProps} props */
export function SourcesLine({ session, onOpen, open }) {
  const sources = session.pageSources;
  const readable = useMemo(
    () => ({ state$: sources.sources$, snapshot: () => sources.snapshot() }),
    [sources],
  );
  const snapshot = useStore(readable);
  const populated = Object.keys(snapshot).length > 0;
  const [now, setNow] = useState(Date.now);
  // The existing lookup machine finds a first source created while this
  // Page is open, or reads the cached sources document on an offline open.
  useEffect(() => session.sources.demand(), [session]);
  useEffect(() => {
    if (!populated) return;
    const subscription = sourceLineClock().subscribe(setNow);
    return () => subscription.unsubscribe();
  }, [populated]);
  return <SourcesLineView value={sourceLine(snapshot, now)} onOpen={onOpen} open={open} />;
}
