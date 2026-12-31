/**
 * The gateway's side of live tables: read_table, edit_table and delete_table, the browser's
 * /api/tables routes, and the tables an edit_page places. Each finds the table
 * object by id and forwards the caller's credentials; the object decides access
 * (table-host.ts).
 */
import { TABLE_BLOCK, TABLE_QUERY_FIELDS, validTableId } from "../shared/tables.ts";
import { viewTables } from "../shared/view-dependencies.ts";
import { validNonce } from "../model/nonce.ts";
import { validateViewOperation } from "../model/view-doc.ts";
import { isMap } from "../model/view-record.ts";
import { HttpError, authenticate, json, logFailure, readJson, requireWrite } from "./auth.ts";
import { TRASHED_TABLES_PATH } from "./host-support.ts";
import { forwarded, requireProjectReader } from "./gateway-forward.ts";
import {
  contentSelector,
  resolveProjectContent,
  type NamedDurableObjectNamespace,
  type ProjectContentEnv,
} from "./project-content.ts";
import { requirePageIdArgument } from "./spaces.ts";
import { TABLE_ROWS_PATH } from "./table-access.ts";
import {
  COLUMNAR_FORMATS,
  encodeTable,
  type ColumnarFormat,
  type WholeTable,
} from "./table-columnar.ts";
import { readResponseJson, untilAborted } from "./tool-deadline.ts";

export const TABLE_OPERATIONS: readonly string[] = Object.freeze([
  "read_table",
  "edit_table",
  "delete_table",
]);
export type TableEnv = ProjectContentEnv & {
  TABLES?: NamedDurableObjectNamespace;
  NOTEBOOK_CLOUD_PUBLIC_ORIGIN?: string;
};
type Args = Record<string, unknown>;
/** The caller's own Page limit, which is their table limit too (page-quota.ts).
 * It is asked for only when a table is made. */
export type TableLimit = () => Promise<number>;

const invalidId = () =>
  new HttpError(400, "table_id is the tbl_… id edit_table returned", "invalid_table");

function tableObject(env: TableEnv, tableId: unknown) {
  if (!validTableId(tableId)) throw invalidId();
  if (!env.TABLES) throw new HttpError(503, "Live tables are off here", "table_unavailable");
  return env.TABLES.getByName(tableId);
}

/** A new table's id. It is worked out from the maker and the nonce, so a create
 * sent again finds the table the first one made. The principal comes from the
 * credential, so nobody else can arrive at the same id. */
export async function newTableId(principal: string, nonce: unknown): Promise<string> {
  if (!validNonce(nonce))
    throw new HttpError(
      400,
      "nonce must be 1–128 characters, new for each request",
      "invalid_nonce",
    );
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(JSON.stringify(["pages-table", principal, nonce])),
  );
  return `tbl_${[...new Uint8Array(digest).subarray(0, 16)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("")}`;
}

/** Tables read_table names for one Page: that many it shows, and that many more
 * that belong to it. */
const LISTED_TABLES = 50;

/** The Page a call names, by page_id or by a Project whose content it is. */
async function namedPage(request: Request, env: TableEnv, args: Args, signal: AbortSignal) {
  if (args.page_id === undefined && args.project_id === undefined) return undefined;
  const projectId = contentSelector(args);
  if (!projectId) return requirePageIdArgument(args.page_id);
  await untilAborted(requireProjectReader(request, env, projectId), signal);
  const target = await resolveProjectContent(env, { project_id: projectId }, signal);
  return requirePageIdArgument(target.page_id);
}

/** Run read_table, edit_table or delete_table. */
export async function tableTool(
  request: Request,
  env: TableEnv,
  operation: string,
  input: Args,
  principal: string,
  signal: AbortSignal,
  limit: TableLimit,
): Promise<Response> {
  if (operation === "delete_table") {
    const { table_id: id, ...deletion } = input;
    return untilAborted(
      tableObject(env, id).fetch(forwarded(request, "/internal/table/delete", deletion), {
        signal,
      }),
      signal,
    );
  }
  const pageId = await namedPage(request, env, input, signal);
  const { page_id: _page, project_id: _project, table_id: tableId, ...args } = input;
  const call = (id: unknown, path: string, body: Args) =>
    untilAborted(
      tableObject(env, id).fetch(
        forwarded(request, path, { ...body, ...(pageId && { page_id: pageId }) }),
        { signal },
      ),
      signal,
    );
  if (operation === "edit_table") {
    if (tableId !== undefined) {
      if (!validNonce(args.nonce))
        throw new HttpError(400, "nonce must be 1–128 characters", "invalid_nonce");
      return call(tableId, "/internal/table/edit", args);
    }
    if (!pageId)
      throw new HttpError(
        400,
        "Name a table_id to change a table, or a page_id or project_id to make one there",
        "invalid_table",
      );
    const made = await newTableId(principal, args.nonce);
    // Last, so an argument by that name can't stand in for it.
    return call(made, "/internal/table/create", { ...args, page_limit: await limit() });
  }
  if (tableId !== undefined) return call(tableId, "/internal/table/read", args);
  if (!pageId)
    throw new HttpError(400, "Pass a table_id, or a page_id to list its tables", "invalid_table");
  if (TABLE_QUERY_FIELDS.some((name) => args[name] !== undefined) || args.history !== undefined)
    throw new HttpError(400, "Name a table_id to read rows", "invalid_table");
  const listed = await untilAborted(
    env.PAGES.getByName(pageId).fetch(
      forwarded(request, "/internal/tool", { operation, arguments: { page_id: pageId } }),
      { signal },
    ),
    signal,
  );
  if (!listed.ok) return listed;
  const found = await readResponseJson(listed, signal);
  const idsOf = (key: string) =>
    isMap(found) && Array.isArray(found[key]) ? (found[key] as unknown[]) : [];
  const placed = new Set(idsOf("table_ids"));
  const describe = async (id: unknown) => {
    const answer = await call(id, "/internal/table/read", { describe: true });
    const body = await readResponseJson(answer, signal);
    if (answer.ok && isMap(body)) return body;
    const gone = isMap(body) && body.code === "table_deleted";
    return { table_id: id, ...(gone ? { deleted: true } : { unavailable: true }) };
  };
  // A table that belongs here is listed with or without a node. Any other the
  // Page was told of has been taken off it.
  const [shown, others] = await Promise.all([
    Promise.all([...placed].slice(0, LISTED_TABLES).map(describe)),
    Promise.all(
      idsOf("known_ids")
        .filter((id) => !placed.has(id))
        .slice(0, LISTED_TABLES)
        .map(describe),
    ),
  ]);
  const tables = [...shown, ...others.filter((table) => "belongs_here" in table)];
  return json({ page_id: pageId, tables });
}

/** The live tables a set_view would read. An operation the Page will refuse has
 * none, and the Page words the refusal. */
function operationTables(op: Args): string[] {
  try {
    return viewTables(validateViewOperation(op));
  } catch {
    return [];
  }
}

/** Put each table an edit_page inserts, or gives a view to read, on the Page, so
 * the people who read the Page can see it. It takes edit access to the table,
 * unless it is there already. Called with `check` before the edit, which refuses
 * a table that couldn't be put there, and without it once the edit has landed, so
 * a refused edit shares nothing. Answers the first refusal, or undefined. */
export async function placeInsertedTables(
  request: Request,
  env: TableEnv,
  pageId: string,
  operations: unknown,
  signal: AbortSignal,
  { check = false } = {},
): Promise<Response | undefined> {
  const ids = new Set<unknown>();
  for (const op of Array.isArray(operations) ? operations : []) {
    if (!isMap(op)) continue;
    if (op.op === "insert_node" && op.type === TABLE_BLOCK && isMap(op.attrs))
      ids.add(op.attrs.table_id);
    // A dataframe names a table where it would name a source.
    if (isMap(op.attrs) && isMap(op.attrs.binding) && validTableId(op.attrs.binding.source_id))
      ids.add(op.attrs.binding.source_id);
    if (op.op === "set_view") for (const id of operationTables(op)) ids.add(id);
  }
  for (const id of ids) {
    // The Page's own check words this refusal.
    if (!validTableId(id)) continue;
    const answer = await untilAborted(
      tableObject(env, id).fetch(
        forwarded(request, "/internal/table/place", { page_id: pageId, on: pageId, check }),
        { signal },
      ),
      signal,
    );
    if (!answer.ok) return answer;
    await answer.body?.cancel();
  }
  return undefined;
}

/** Take each table whose last node an edit_page's delete_node removed off the
 * Page, as inserting the node put it there. `result` is the edit's receipt, so
 * the same nonce again finishes what a lost request left. A table the Page
 * shows again by then stays, and so does one on the Page it belongs to.
 *
 * Answers the ids of the tables taken off, or a Response when it couldn't be
 * settled. */
export async function unplaceDeletedTables(
  request: Request,
  env: TableEnv,
  pageId: string,
  result: unknown,
  signal: AbortSignal,
): Promise<Response | string[]> {
  const edits = isMap(result) && Array.isArray(result.edits) ? result.edits : [];
  const deleted = new Set(
    edits.flatMap((edit) => (isMap(edit) && Array.isArray(edit.table_ids) ? edit.table_ids : [])),
  );
  if (!deleted.size) return [];
  const listed = await untilAborted(
    env.PAGES.getByName(pageId).fetch(
      forwarded(request, "/internal/tool", {
        operation: "read_table",
        arguments: { page_id: pageId },
      }),
      { signal },
    ),
    signal,
  );
  if (!listed.ok) return listed;
  const shown = await readResponseJson(listed, signal);
  for (const key of ["table_ids", "bound_ids"])
    for (const id of isMap(shown) && Array.isArray(shown[key]) ? (shown[key] as unknown[]) : [])
      deleted.delete(id);
  const removed: string[] = [];
  for (const id of deleted) {
    const answer = await untilAborted(
      tableObject(env, id).fetch(
        forwarded(request, "/internal/table/place", { on: pageId, remove: true }),
        { signal },
      ),
      signal,
    );
    if (answer.status >= 500 || answer.status === 429) return answer;
    const body = await readResponseJson(answer, signal);
    if (answer.ok && isMap(body) && !body.home) removed.push(String(id));
  }
  return removed;
}

const BROWSER_PATHS: Readonly<Record<string, string>> = Object.freeze({
  "": "/internal/table/edit",
  read: "/internal/table/read",
  place: "/internal/table/place",
  places: "/internal/table/places",
  delete: "/internal/table/delete",
});

/** Pages one Empty Trash check may name. The browser asks again for more. */
export const TRASH_CHECK_PAGES = 25;
/** What emptying Trash would do to live tables, one answer for each Page. The
 * browser adds them up (viewer/trash.ts), since a table on two of the Pages goes
 * only when both do. A Page that didn't answer says so. */
async function trashedTables(request: Request, env: TableEnv, pageIds: unknown) {
  if (!Array.isArray(pageIds) || pageIds.length > TRASH_CHECK_PAGES)
    throw new HttpError(400, `page_ids lists at most ${TRASH_CHECK_PAGES} Pages`, "invalid_table");
  const ids = pageIds.map((id) => requirePageIdArgument(id));
  const pages = await Promise.all(
    ids.map(async (page_id) => {
      try {
        const answer = await env.PAGES.getByName(page_id).fetch(
          forwarded(request, TRASHED_TABLES_PATH, { page_id }),
        );
        if (answer.ok) return (await answer.json()) as Args;
        await answer.body?.cancel();
        // Restored or deleted elsewhere: emptying Trash takes nothing with it.
        if (answer.status < 500 && answer.status !== 429) return { page_id };
      } catch (error) {
        logFailure(error, "trashed-tables");
      }
      return { page_id, unavailable: true };
    }),
  );
  return json({ pages });
}

/** The whole table in columns. The tag names the last edit, so a reader that
 * polls is told nothing changed without the table being encoded again. */
async function wholeTable(
  request: Request,
  env: TableEnv,
  tableId: string,
  format: ColumnarFormat,
): Promise<Response> {
  if (request.method !== "GET") throw new HttpError(405, "Use GET");
  await authenticate(request, env);
  const tags = request.headers.get("if-none-match") ?? "";
  const known = [...tags.matchAll(/"(\d+)-(\w+)"/g)].flatMap(([, seq, of]) =>
    of === format ? [Number(seq)] : [],
  );
  const page_id = new URL(request.url).searchParams.get("page_id") ?? undefined;
  const internal = forwarded(request, TABLE_ROWS_PATH, { known, page_id });
  // A browser sends no Origin with a GET, and the table's object takes a POST.
  // authenticate has refused another site's request by now.
  if (!internal.headers.has("origin"))
    internal.headers.set("origin", new URL(env.NOTEBOOK_CLOUD_PUBLIC_ORIGIN || request.url).origin);
  const answer = await tableObject(env, tableId).fetch(internal);
  if (!answer.ok) return answer;
  const table = (await answer.json()) as { seq: number } & Partial<WholeTable>;
  const headers = {
    ETag: `"${table.seq}-${format}"`,
    "Cache-Control": "private, no-cache",
    Vary: "Authorization, Cookie",
    "X-Content-Type-Options": "nosniff",
  };
  if (!table.rows) return new Response(null, { status: 304, headers });
  return new Response((await encodeTable(table as WholeTable, format)) as BodyInit, {
    headers: {
      ...headers,
      "Content-Type": COLUMNAR_FORMATS[format],
      "Content-Disposition": `attachment; filename="${tableId}.${format}"`,
    },
  });
}

/** The browser's routes, or undefined for a path that isn't one:
 * `POST /api/tables` makes a table on `page_id`; `POST /api/tables/<id>` edits
 * it; `/read`, `/place`, `/places` and `/delete` go with it; `GET …/live` is the feed.
 * `POST /api/tables/trash` is Empty Trash's check.
 * `GET /api/tables/<id>/rows.parquet` and `/rows.arrow` are the whole table. */
export async function tableRoute(
  request: Request,
  env: TableEnv,
  pathname: string,
  limit: (identity: Awaited<ReturnType<typeof authenticate>>) => Promise<number>,
): Promise<Response | undefined> {
  const whole = /^\/api\/tables\/([^/]+)\/rows\.(parquet|arrow)$/.exec(pathname);
  if (whole) return wholeTable(request, env, whole[1], whole[2] as ColumnarFormat);
  const match = /^\/api\/tables(?:\/([^/]+)(?:\/(live|read|place|places|delete))?)?$/.exec(
    pathname,
  );
  if (!match) return undefined;
  const [, tableId, action = ""] = match;
  if (action === "live") {
    if (request.headers.get("upgrade")?.toLowerCase() !== "websocket")
      throw new HttpError(426, "Use a WebSocket");
    return tableObject(env, tableId).fetch(request);
  }
  if (request.method !== "POST") throw new HttpError(405, "Use POST");
  const identity = await authenticate(request, env);
  if (action !== "read" && action !== "places") requireWrite(identity);
  const body = await readJson(request);
  if (!isMap(body)) throw new HttpError(400, "Table arguments must be an object");
  if (tableId === "trash" && !action) return trashedTables(request, env, body.page_ids);
  if (tableId === undefined)
    return tableObject(env, await newTableId(identity.principal, body.nonce)).fetch(
      forwarded(request, "/internal/table/create", {
        ...body,
        page_limit: await limit(identity),
      }),
    );
  return tableObject(env, tableId).fetch(forwarded(request, BROWSER_PATHS[action], body));
}
