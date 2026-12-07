// Interprets dataframe-copy-machine.ts for a Page block's editor.
//
// The pasted HTML, its insertion target and the AbortController stay here,
// keyed by token; the machine sees only tokens. The editor owns the
// document: it captures where the paste goes when it starts and lands it
// when asked.
import { Node, parse } from "wordgard/doc";
import { dataframeCopyMachine } from "./dataframe-copy-machine.ts";
import { foreignDataframes } from "./wordgard-model.ts";
import { clipboardCopyId, lookupCopy } from "./copy-registry.ts";
import { resolveImageInsertion, selectionUnmoved } from "./image-upload.ts";
import { GardSelection } from "wordgard/state";
import { imageAssetUrl, validAssetId } from "../shared/image-assets.ts";
import { PARQUET_MEDIA_TYPE } from "../shared/dataset-assets.ts";

export type DataframeCopyState = import("./dataframe-copy-machine.ts").DataframeCopyState;
export type DataframeCopyEvent = import("./dataframe-copy-machine.ts").DataframeCopyEvent;
export type DataframeCopyEffect = import("./dataframe-copy-machine.ts").DataframeCopyEffect;
export type CopyRecord = import("./copy-registry.ts").CopyRecord;
export type HtmlParser = import("./copy-registry.ts").HtmlParser;
export type ForeignDataframeSource = { pageId: string; assetId: string; src: string };
export type HeldPasteTarget = { from: unknown; to: unknown };
export type HeldPasteChange = {
  from: number;
  to?: number;
  insert: import("wordgard/doc").Slice;
  fit: true;
};
export type DataframeCopyJob = {
  html: string;
  target: unknown;
  sources: ForeignDataframeSource[];
  skipped: string | null;
  title: string | null;
  copied: Map<string, string>;
  controller?: AbortController;
};

export const COPYING = "Copying the table's data from another Page…";
const TITLE_INSTEAD = "Pasted its title instead.";
/** Distinct tables one paste copies; the rest paste as titles. */
export const PASTE_TABLE_LIMIT = 8;
/** Copies one paste runs at a time. */
export const PASTE_COPY_CONCURRENCY = 2;
export const NOT_BROUGHT =
  "A table's data wasn't brought over, so it pasted as its title. Copy the table from its Page in this browser to bring its data.";

/**
 * What the Page asks before a paste brings `count` tables' data from the
 * Page titled `title` in the copy record (never the clipboard's title).
 */
export const confirmQuestion = ({
  count,
  title,
}: {
  count: number;
  title?: string | null;
}): string =>
  `Bring the data for ${count === 1 ? "1 table" : `${count} tables`} from ${
    title ? `"${title}"` : "another Page"
  } into this Page?`;
export const OVER_LIMIT = `Only ${PASTE_TABLE_LIMIT} tables' data copies in one paste; the rest pasted as titles.`;

/**
 * Run `task` over `items`, PASTE_COPY_CONCURRENCY at a time, settling as
 * Promise.allSettled does.
 */
async function copyAll<T, R>(
  items: readonly T[],
  task: (item: T) => Promise<R>,
): Promise<PromiseSettledResult<R>[]> {
  const results: PromiseSettledResult<R>[] = Array.from({ length: items.length });
  let index = 0;
  const worker = async () => {
    while (index < items.length) {
      const at = index++;
      try {
        results[at] = { status: "fulfilled", value: await task(items[at]) };
      } catch (reason) {
        results[at] = { status: "rejected", reason };
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(PASTE_COPY_CONCURRENCY, items.length) }, worker));
  return results;
}

/**
 * Copy the dataset at `source` ({ pageId, assetId }) onto `pageId`, with
 * the reader's own session. Resolves to this Page's src for it. A refusal
 * keeps its HTTP status on the error.
 */
export async function copyPageDataset(
  pageId: string,
  source: { pageId: string; assetId: string },
  signal?: AbortSignal,
  request: typeof fetch = fetch,
): Promise<string> {
  const url = imageAssetUrl(pageId, source.assetId);
  const response = await request(url, {
    method: "POST",
    credentials: "same-origin",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ from_page_id: source.pageId }),
    signal,
  });

  let result: Record<string, unknown> | null = null;
  try {
    const parsed = await response.json();
    if (parsed && typeof parsed === "object") result = parsed as Record<string, unknown>;
  } catch {}
  if (!response.ok) {
    const nestedError =
      result?.error && typeof result.error === "object"
        ? (result.error as { message?: unknown }).message
        : result?.error;
    throw Object.assign(Error(String(nestedError ?? `Copy failed (${response.status}).`)), {
      status: response.status,
    });
  }
  if (
    !validAssetId(result?.asset_id) ||
    result.asset_id !== source.assetId ||
    result.url !== url ||
    result.mime_type !== PARQUET_MEDIA_TYPE
  )
    throw Error("The server returned an invalid dataset reference.");
  return url;
}

/**
 * Pasted HTML as a slice for `state`, read as the editor reads a paste: HTML
 * Wordgard copied keeps its open ends, other HTML collapses whitespace, and
 * `filters` (the editor's clipboardInputFilter facet) run after. The HTML is
 * parsed in `document`, a detached one, so nothing in it loads or runs.
 */
export function pastedSlice(
  state: import("wordgard/state").GardState,
  html: string,
  {
    document,
    filters = [],
  }: {
    document: Document;
    filters?: readonly ((
      slice: import("wordgard/doc").Slice,
      state: import("wordgard/state").GardState,
    ) => import("wordgard/doc").Slice)[];
  },
): import("wordgard/doc").Slice {
  const container = document.createElement("div");
  container.innerHTML = html.replace(/^(\s*<meta [^>]*>)*/, "");
  const fromWordgard = container.querySelector("[wg-content=true]");
  let slice = parse.slice(state.schema, container, {
    collapseWhiteSpace: !fromWordgard,
    isOpen: fromWordgard
      ? (element) => {
          const open = element.getAttribute("wg-open") as "start" | "end" | "start end" | null;
          return open || "";
        }
      : (_element, tag) => (tag.type.isolating ? "" : "start end"),
  });
  for (const filter of filters) slice = filter(slice, state);
  return slice;
}

/**
 * Whether a paste or drop reads the clipboard's HTML, as Wordgard decides:
 * its text wins in a code block and for paste-as-plain-text, and then a
 * held paste has nothing to do. `at` is the position the paste reads its
 * context from.
 */
export function readsPastedHTML(
  state: import("wordgard/state").GardState,
  transfer: DataTransfer | null | undefined,
  { at, plain = false }: { at: number; plain?: boolean },
): boolean {
  if (!transfer?.getData("text/html")) return false;
  const text =
    transfer.getData("text/plain") || transfer.getData("Text") || transfer.getData("text/uri-list");
  if (!text) return true;
  if (plain) return false;
  return !state.doc.resolve(at).parent.node.type.hasRole(Node.Role.Code);
}

/**
 * The change that lands a held paste: it replaces the range the person had
 * selected, `target.from` to `target.to` (two captured insertions,
 * image-upload.ts), as Wordgard's own paste does. When an end no longer
 * resolves, the paste goes in at the end that does, the caret end first.
 * The editor dispatches it in `{ correct, local: true }`, as Wordgard's own
 * paste does.
 */
export function heldPasteChange(
  replica: unknown,
  target: HeldPasteTarget,
  map: unknown,
  insert: import("wordgard/doc").Slice,
): HeldPasteChange {
  const resolve = (end: unknown): number | null => {
    try {
      return resolveImageInsertion(replica, end, map);
    } catch {
      return null;
    }
  };
  const to = resolve(target.to),
    from = target.from === target.to ? to : resolve(target.from);
  if (to === null && from === null)
    throw Error("The place you pasted changed before the table copied. Paste again.");
  if (to !== null && from !== null && from <= to) return { from, to, insert, fit: true };
  return { from: (to ?? from) as number, insert, fit: true };
}

/**
 * Where the caret goes once a held paste lands with `change`. If the
 * person's selection is where it was when they pasted, the caret goes after
 * the pasted content, as after Wordgard's own paste. If they typed or moved
 * it while the paste was held, the selection is theirs: undefined lets the
 * editor map it through the change.
 */
export function heldPasteSelection(
  replica: unknown,
  target: HeldPasteTarget,
  map: unknown,
  selection: unknown,
  change: HeldPasteChange,
):
  | ((
      cx: import("wordgard/state").GardSelection.Context,
      changes: import("wordgard/doc").ChangeSet,
    ) => GardSelection)
  | undefined {
  if (!selectionUnmoved(replica, target.to, map, selection)) return undefined;
  const end = change.to ?? change.from;
  return (cx, changes) => GardSelection.near(cx, changes.mapPos(end, 1), -1);
}

/**
 * Land a held paste: replace the captured range with `slice`, in the shape
 * Wordgard's own paste dispatches (corrected as a whole and kept narrow, so
 * an opened node doesn't swallow what follows), and put the caret after it
 * when the selection hasn't moved. `dispatch(spec)` applies the transaction
 * through the editor and returns whether the Page accepted it (the binding's
 * commit didn't refuse it). Throws when it was refused. A paste that changes
 * nothing, such as a table replacing an identical one, is accepted.
 */
export function landHeldPaste({
  replica,
  target,
  map,
  slice,
  selection,
  dispatch,
}: {
  replica: unknown;
  target: HeldPasteTarget;
  map: unknown;
  slice: import("wordgard/doc").Slice;
  selection: unknown;
  dispatch: (spec: Record<string, unknown>) => unknown;
}) {
  const change = heldPasteChange(replica, target, map, slice);
  const accepted = dispatch({
    changes: { correct: change, local: true },
    selection: heldPasteSelection(replica, target, map, selection, change),
    userEvent: "input.paste",
  });
  if (accepted !== true) throw Error("The paste didn't land. Paste it again.");
}

/**
 * What the Page says when a table's data didn't copy.
 */
export function copyFailure(error: unknown): string {
  const err =
    error !== null && typeof error === "object"
      ? (error as { status?: unknown; message?: unknown })
      : null;
  const status = err?.status;
  if (status === 401 || status === 403)
    return `You don't have access to the Page this table came from. ${TITLE_INSTEAD}`;
  if (status === 404)
    return `This table's data is no longer on the Page it came from. ${TITLE_INSTEAD}`;
  if (status === undefined)
    return `Couldn't reach Pages to copy the table's data. ${TITLE_INSTEAD}`;
  const reason = String(err?.message ?? "").replace(/[.\s]+$/, "");
  return `Couldn't copy the table's data${reason ? `: ${reason}` : ""}. ${TITLE_INSTEAD}`.slice(
    0,
    240,
  );
}

/**
 * - pageId: this Page.
 * - copy(source, signal): resolves to this Page's src for `source`. Defaults
 *   to the host's copy route.
 * - insert(html, target, copied): land the paste at `target` with `copied`
 *   (source src → this Page's src) applied. Throws when it can't.
 * - onState(state): the machine state after each step.
 * - parser: a DOMParser, for reading the pasted HTML.
 * - lookup(id): this browser's copy record for a clipboard's copy id
 *   (copy-registry.ts lookupCopy).
 */
export function createDataframeCopier({
  pageId,
  copy = (source, signal) => copyPageDataset(pageId, source, signal),
  insert,
  onState = () => {},
  parser,
  lookup = (id) => lookupCopy(id),
}: {
  pageId: string;
  copy?: (source: ForeignDataframeSource, signal: AbortSignal) => Promise<string>;
  insert: (html: string, target: unknown, copied: Map<string, string>) => void;
  onState?: (state: DataframeCopyState) => void;
  parser?: HtmlParser;
  lookup?: (id: string | null) => CopyRecord | null;
}) {
  let state = dataframeCopyMachine.initial,
    next = 0,
    alive = true;

  const jobs: Map<number, DataframeCopyJob> = new Map();
  const held = () => state.name === "confirming" || state.name === "copying";

  function step(
    event: DataframeCopyEvent,
  ): import("../shared/machine.ts").TransitionResult<DataframeCopyState, DataframeCopyEffect> {
    if (!alive) return { state, effects: [], rejected: "closed" };
    const result = dataframeCopyMachine.step(state, event);
    if (result.rejected) return result;
    state = result.state;
    // Report before the effects: an insert that fails steps again, and its
    // state is the one the Page should end on.
    onState(state);
    for (const effect of result.effects) run(effect);
    return result;
  }

  function run({ type, token }: DataframeCopyEffect) {
    const job = jobs.get(token);
    if (type === "copy") {
      if (!job) return;
      job.controller = new AbortController();
      const { signal } = job.controller;
      copyAll(job.sources, (source) =>
        signal.aborted ? Promise.reject(signal.reason) : copy(source, signal),
      ).then((results) => {
        if (signal.aborted) return;

        let failure: unknown;
        results.forEach((result, index) => {
          if (result.status === "fulfilled") job.copied.set(job.sources[index].src, result.value);
          else failure ??= result.reason;
        });
        // Every reason a table landed as its title, the request failure first.
        const message = [failure !== undefined && copyFailure(failure), job.skipped]
          .filter(Boolean)
          .join(" ");
        if (message) step({ type: "failed", token, message });
        else step({ type: "copied", token });
      });
    } else if (type === "abort") {
      job?.controller?.abort();
      jobs.delete(token);
    } else if (type === "insert") {
      jobs.delete(token);
      if (!job) return;
      try {
        insert(job.html, job.target, job.copied);
      } catch (error) {
        const errorMessage =
          error !== null && typeof error === "object" && "message" in error
            ? (error as { message?: unknown }).message
            : undefined;
        step({
          type: "problem",
          message: String(errorMessage || "The paste couldn't be added.").slice(0, 240),
        });
      }
    }
  }
  return {
    get state(): DataframeCopyState {
      return state;
    },
    /**
     * Paste or drop of `html` at `target()`: true when it holds tables
     *   from another Page that this browser copied and the copy started, so
     *   the editor leaves the event to it. False lets the editor paste it now,
     *   those tables as titles; when the tables weren't this browser's own,
     *   the Page says so.
     */
    accept(html: string, target: () => unknown): boolean {
      if (!alive || held()) return false;

      const foreign: ForeignDataframeSource[] = foreignDataframes(html, pageId, parser);
      if (!foreign.length) return false;
      // Only the id is read from the clipboard; the record says which Page
      // and assets this browser copied.
      const record = lookup(clipboardCopyId(html, parser));
      const own = foreign.filter(
        (source) => record?.page === source.pageId && record.assets.includes(source.assetId),
      );
      const sources = own.slice(0, PASTE_TABLE_LIMIT);
      const skipped =
        [own.length > sources.length && OVER_LIMIT, own.length < foreign.length && NOT_BROUGHT]
          .filter(Boolean)
          .join(" ") || null;
      if (!sources.length) {
        if (skipped) step({ type: "problem", message: skipped });
        return false;
      }

      let at: unknown;
      try {
        at = target();
      } catch {
        return false;
      }
      const token = ++next;
      jobs.set(token, {
        html,
        target: at,
        sources,
        skipped,
        title: record?.title ?? null,
        copied: new Map(),
      });
      return !step({ type: "start", token }).rejected;
    },
    /**
     * While confirming: what the Page asks, from the copy record.
     */
    get question(): string | null {
      const job = state.name === "confirming" ? jobs.get(state.token) : undefined;
      return job ? confirmQuestion({ count: job.sources.length, title: job.title }) : null;
    },
    /**
     * Bring the data of the held paste `token` names: the copies start.
     *   `token` is the one the question was shown for (state.token).
     */
    confirm(token: number) {
      return step({ type: "confirm", token });
    },
    /**
     * Land the held paste `token` names now, its tables from other Pages
     *   as titles.
     */
    decline(token: number) {
      return step({ type: "decline", token });
    },
    cancel() {
      return step({ type: "cancel" });
    },
    destroy() {
      if (held()) step({ type: "cancel" });
      alive = false;
    },
  };
}
