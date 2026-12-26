/**
 * One live table: a Durable Object of its own, so its rows, its memory and its
 * writes are apart from every Page that shows it. table-store.ts holds the
 * data; this file decides who may reach it and tells open tabs what changed.
 *
 * Access. A table has no access list. It has a home, the Page document it was
 * made in (a Project's own content document when the maker can edit that), and
 * the Pages it has been placed on. A caller has the most access any of those
 * gives them, asked of that Page's host with the caller's own credentials on
 * each request. Placing a table on a Page therefore shares it with that Page's
 * people, and takes an edit right to both.
 *
 * Writes. Access is settled first, since it waits on other objects. The write
 * itself is synchronous, so nothing comes between its check and its commit.
 * The runtime holds the answer and the broadcast until the write is durable.
 *
 * Open tabs. A socket gets the whole table, or the changes since the edit it
 * names, then each change as it lands. It is admitted for LEASE_MS and sent
 * nothing after that: the tab opens another, which is admitted again. So
 * someone whose access is removed stops seeing changes within a lease.
 */
import type { DurableObjectState, WebSocket as WorkerSocket } from "@cloudflare/workers-types";
import {
  TABLE_MUTATION_FIELDS,
  TABLE_QUERY_FIELDS,
  TableRefusal,
  validTableId,
  type TableQuery,
} from "../shared/tables.ts";
import { TABLE_LEASE_MS, type TableFrame } from "../shared/table-frames.ts";
import { isMap } from "../model/view-record.ts";
import { validNonce } from "../model/nonce.ts";
import { HttpError, errorResponse, json, logFailure, readJson } from "./auth.ts";
import { forwarded } from "./gateway-forward.ts";
import type { HostEnv } from "./host-env.ts";
import { fingerprint } from "./mutations.ts";
import { resolveProjectContent } from "./project-content.ts";
import { validPageId } from "./registration.ts";
import { holdUntilSettled } from "./request-hold.ts";
import { socketPair, socketUpgrade } from "./socket-upgrade.ts";
import { StateRateLimiter } from "./state-rate-limiter.ts";
import { withPagesSecrets } from "./sts-secrets.ts";
import {
  TableStore,
  type Committed,
  type TableActor,
  type TableHome,
  type TableStorage,
} from "./table-store.ts";

/** What a Page's host says of a caller (page-router.ts /internal/table-access). */
export type PageTableAccess = {
  page_id: string;
  title: string;
  can_write: boolean;
  /** The Page's Project, and whether this is the Project's own content. */
  project_id: string | null;
  project_content: boolean;
  actor: TableActor;
};
type Access = { actor: TableActor; canWrite: boolean; pages: Map<string, PageTableAccess> };
type Attachment = { until: number };

/** Rows in one frame of a first load, and the bytes that end one early. */
const FRAME_ROWS = 500;
const FRAME_CHARS = 256 * 1024;

const only = (args: Record<string, unknown>, names: readonly string[]) =>
  Object.fromEntries(
    names.flatMap((name) => (args[name] === undefined ? [] : [[name, args[name]]])),
  );
const missing = () =>
  new HttpError(
    404,
    "No live table with that table_id, or you don't have access to it.",
    "table_not_found",
  );
/** A table refusal with its status, code and details for the caller. */
export function tableRefusal(error: unknown): unknown {
  if (!(error instanceof TableRefusal)) return error;
  return Object.assign(
    new HttpError(error.status, error.message, error.code),
    error.details ? { details: error.details } : {},
  );
}

export class LiveTable {
  readonly ctx: DurableObjectState;
  env: HostEnv;
  readonly store: TableStore;
  readonly #rate = new StateRateLimiter();

  constructor(ctx: DurableObjectState, env: HostEnv) {
    this.ctx = ctx;
    this.env = env;
    this.store = new TableStore(ctx.storage as unknown as TableStorage);
  }

  get tableId(): string {
    return String(this.ctx.id.name);
  }

  fetch(request: Request): Promise<Response> {
    const work = this.#run(request).catch((error) => errorResponse(tableRefusal(error), "table"));
    holdUntilSettled(this.ctx, work);
    return work;
  }

  async #run(request: Request): Promise<Response> {
    this.env = await withPagesSecrets(this.env);
    const url = new URL(request.url);
    if (request.headers.get("upgrade")?.toLowerCase() === "websocket")
      return this.#open(request, url);
    const body = await readJson(request);
    if (!isMap(body)) throw new HttpError(400, "Table arguments must be an object");
    switch (url.pathname) {
      case "/internal/table/create":
        return json(await this.#create(request, body));
      case "/internal/table/edit":
        return json(await this.#edit(request, body));
      case "/internal/table/read":
        return json(await this.#read(request, body));
      case "/internal/table/place":
        return json(await this.#place(request, body));
      case "/internal/table/places":
        return json(await this.#places(request, body));
    }
    throw new HttpError(404, "Not found");
  }

  /** What `pageId`'s host gives the caller, or null for a refusal. */
  async #ask(request: Request, pageId: string): Promise<PageTableAccess | null> {
    const response = await this.env.PAGES.getByName(pageId).fetch(
      forwarded(request, "/internal/table-access", { page_id: pageId }),
    );
    if (response.ok) return (await response.json()) as PageTableAccess;
    const body: unknown = await response.json().catch(() => undefined);
    // A bad credential is the caller's to fix, whichever Page was asked.
    if (response.status === 401)
      throw new HttpError(
        401,
        isMap(body) && typeof body.error === "string" ? body.error : "Sign in to continue",
        isMap(body) && typeof body.code === "string" ? body.code : undefined,
      );
    if (response.status >= 500 || response.status === 429)
      throw Object.assign(
        new HttpError(503, "This table is temporarily unavailable", "table_unavailable"),
        { retryable: true },
      );
    return null;
  }

  /** The caller's access: `hint`, the Page they came from, is asked first when
   * the table is on it, then the home, then the other places, until one lets
   * them write. A Page that can't answer matters only if no other one does. */
  async #access(
    request: Request,
    { hint, write = false }: { hint?: unknown; write?: boolean } = {},
  ): Promise<Access> {
    if (!this.store.exists()) throw missing();
    const listed = [this.store.home.page_id, ...this.store.places()];
    const order = new Set(
      typeof hint === "string" && listed.includes(hint) ? [hint, ...listed] : listed,
    );
    const pages = new Map<string, PageTableAccess>();
    let failure: unknown;
    for (const pageId of order) {
      let answer: PageTableAccess | null;
      try {
        answer = await this.#ask(request, pageId);
      } catch (error) {
        if (error instanceof HttpError && error.status === 401) throw error;
        failure ??= error;
        continue;
      }
      if (!answer) continue;
      pages.set(pageId, answer);
      if (answer.can_write) return { actor: answer.actor, canWrite: true, pages };
    }
    const [first] = pages.values();
    if (failure && (write || !first)) throw failure;
    if (!first) throw missing();
    if (write)
      throw new HttpError(403, "You can read this table but not change it", "table_read_only");
    return { actor: first.actor, canWrite: false, pages };
  }

  #receipt = async (request: Request, args: Record<string, unknown>, actor: TableActor) => {
    if (args.nonce === undefined) return undefined;
    if (!validNonce(args.nonce))
      throw new HttpError(400, "nonce must be 1–128 characters", "invalid_nonce");
    const { nonce, page_id: _page, ...rest } = args;
    return {
      key: `${actor.principal}\0${nonce}`,
      digest: await fingerprint(new URL(request.url).pathname, rest, {
        principal: actor.principal,
      }),
    };
  };

  /** The first write. `page_id` names the Page it is made on, and the home is
   * that Page's Project when the maker can edit the Project's own content. */
  async #create(request: Request, args: Record<string, unknown>) {
    if (!validTableId(this.tableId)) throw missing();
    if (!validPageId(args.page_id)) throw new HttpError(400, "Invalid page_id", "invalid_table");
    const page = await this.#ask(request, args.page_id);
    if (!page)
      throw new HttpError(
        403,
        "You need edit access to a Page to put a table on it",
        "table_read_only",
      );
    if (!page.can_write)
      throw new HttpError(403, "You can read this Page but not change it", "table_read_only");
    let home: TableHome = { page_id: page.page_id, project_id: page.project_id };
    if (page.project_id && !page.project_content) {
      const target = await resolveProjectContent(
        this.env,
        { project_id: page.project_id },
        new AbortController().signal,
      ).catch(() => undefined);
      const content = validPageId(target?.page_id)
        ? await this.#ask(request, target.page_id)
        : null;
      home = content?.can_write
        ? { page_id: content.page_id, project_id: page.project_id }
        : { page_id: page.page_id, project_id: null };
    }
    const receipt = await this.#receipt(request, args, page.actor);
    if (!receipt) throw new HttpError(400, "nonce is required", "invalid_nonce");
    const edit = { table_id: this.tableId, ...only(args, TABLE_MUTATION_FIELDS) };
    if (this.store.exists()) {
      const answered = this.store.receipt(receipt);
      if (answered) return this.#answer(answered);
      throw new HttpError(409, "That table exists already", "nonce_conflict");
    }
    if (args.title === undefined || args.columns === undefined)
      throw new HttpError(
        400,
        "A new table needs a title and columns. To change a table, name its table_id.",
        "invalid_table",
      );
    return this.#answer(
      this.store.create(home, page.page_id, edit, { actor: page.actor, at: Date.now(), receipt }),
    );
  }

  async #edit(request: Request, args: Record<string, unknown>) {
    const { actor } = await this.#access(request, { hint: args.page_id, write: true });
    const receipt = await this.#receipt(request, args, actor);
    if (receipt) {
      const answered = this.store.receipt(receipt);
      if (answered) return this.#answer(answered);
    } else {
      const tripped = this.#rate.charge(actor.principal, this.tableId);
      if (tripped)
        throw new HttpError(429, "Too many table edits. Wait a moment.", "table_rate_limited");
    }
    const by = { actor, at: Date.now() };
    if (args.undo !== undefined) {
      if (!Number.isSafeInteger(args.undo) || Object.keys(only(args, TABLE_MUTATION_FIELDS)).length)
        throw new HttpError(400, "undo takes the seq of one edit, alone", "invalid_table");
      const undone = this.store.undo(args.undo as number, { ...by, ...(receipt && { receipt }) });
      this.#broadcast(undone);
      return this.#answer(undone);
    }
    const committed = this.store.commit(
      { table_id: this.tableId, ...only(args, TABLE_MUTATION_FIELDS) },
      {
        ...by,
        ...(typeof args.if_seq === "number" && { ifSeq: args.if_seq }),
        ...(receipt && { receipt }),
      },
    );
    this.#broadcast(committed);
    return this.#answer(committed);
  }

  #answer({ seq, changed, counts, kept }: Committed & { kept?: number }) {
    return {
      ok: true,
      table_id: this.tableId,
      seq,
      changed,
      rows: counts,
      ...(kept !== undefined && { kept }),
    };
  }

  async #read(request: Request, args: Record<string, unknown>) {
    const { canWrite } = await this.#access(request, { hint: args.page_id });
    const { store } = this;
    const about = { table_id: this.tableId, seq: store.seq, can_write: canWrite };
    if (args.describe === true)
      return {
        ...about,
        title: store.title,
        row_count: store.rowCount,
        columns: store.columns().map(({ id, name, type }) => ({ column_id: id, name, type })),
      };
    if (args.history !== undefined) {
      if (!Number.isInteger(args.history) || Number(args.history) < 1 || Number(args.history) > 200)
        throw new HttpError(400, "history is a whole number from 1 to 200", "invalid_table");
      return { ...about, title: store.title, history: store.history(Number(args.history)) };
    }
    return { ...about, ...store.query(only(args, TABLE_QUERY_FIELDS) as TableQuery) };
  }

  /** Put the table on a Page, or take it off one. Either needs edit access to
   * the table, and putting it on needs that to the Page too. `check` answers as
   * putting it on would, and changes nothing. */
  async #place(request: Request, args: Record<string, unknown>) {
    if (!validPageId(args.on)) throw new HttpError(400, "Invalid page_id", "invalid_table");
    await this.#access(request, { hint: args.page_id, write: true });
    if (args.remove === true) this.store.unplace(args.on);
    else {
      const page = await this.#ask(request, args.on);
      if (!page?.can_write)
        throw new HttpError(
          403,
          "You need edit access to a Page to put a table on it",
          "table_read_only",
        );
      this.store.place(args.on, Date.now(), args.check === true);
    }
    return { ok: true, table_id: this.tableId };
  }

  /** The Pages it is on that the caller can open. Others are only counted. */
  async #places(request: Request, args: Record<string, unknown>) {
    const { canWrite, pages } = await this.#access(request, { hint: args.page_id });
    const { home } = this.store;
    const listed = [home.page_id, ...this.store.places()];
    const answers = await Promise.all(
      listed.map(async (id) => pages.get(id) ?? (await this.#ask(request, id).catch(() => null))),
    );
    return {
      can_write: canWrite,
      places: answers.flatMap((page) =>
        page
          ? [
              {
                page_id: page.page_id,
                title: page.title,
                home: page.page_id === home.page_id,
                project_id: page.project_content ? page.project_id : null,
              },
            ]
          : [],
      ),
      hidden: answers.filter((page) => !page).length,
    };
  }

  /** Open a tab's feed. A refusal is sent on the socket, since a browser hides
   * the status of a refused upgrade. */
  async #open(request: Request, url: URL): Promise<Response> {
    const { 0: client, 1: socket } = socketPair();
    const hint = url.searchParams.get("page");
    let access: Access;
    try {
      access = await this.#access(request, { hint });
    } catch (error) {
      const refused = errorResponse(tableRefusal(error), "table");
      const body = (await refused.json()) as { error?: string; code?: string };
      socket.accept();
      send(socket, {
        t: "refused",
        status: refused.status,
        code: body.code ?? null,
        message: body.error ?? "This table couldn't be opened.",
      });
      socket.close(4403, "refused");
      return socketUpgrade(client);
    }
    // From here to acceptWebSocket nothing waits, so no change falls between
    // what is sent and what is broadcast.
    const { store } = this;
    this.ctx.acceptWebSocket(socket);
    socket.serializeAttachment({ until: Date.now() + TABLE_LEASE_MS } satisfies Attachment);
    const since = store.since(Number(url.searchParams.get("since") ?? Number.NaN));
    send(socket, {
      t: "hello",
      seq: store.seq,
      can_write: access.canWrite,
      placed: !hint || store.home.page_id === hint || store.places().includes(hint),
      resumed: !!since,
    });
    if (since) for (const { seq, change } of since) send(socket, { t: "change", seq, change });
    else {
      send(socket, { t: "table", title: store.title, columns: store.columns() });
      let rows: Extract<TableFrame, { t: "rows" }>["rows"] = [];
      let chars = 0;
      const flush = () => {
        if (rows.length) send(socket, { t: "rows", rows });
        rows = [];
        chars = 0;
      };
      for (const { id, position, cells } of store.rows()) {
        rows.push([id, position, cells]);
        for (const value of Object.values(cells)) chars += String(value).length + 16;
        if (rows.length >= FRAME_ROWS || chars >= FRAME_CHARS) flush();
      }
      flush();
    }
    send(socket, { t: "ready", seq: store.seq });
    return socketUpgrade(client);
  }

  #broadcast({ seq, forward }: Committed) {
    if (!forward) return;
    const frame = JSON.stringify({ t: "change", seq, change: forward } satisfies TableFrame);
    const now = Date.now();
    for (const socket of this.ctx.getWebSockets()) {
      const held = socket.deserializeAttachment() as Attachment | null;
      try {
        if (!held || held.until <= now) socket.close(4408, "lease");
        else socket.send(frame);
      } catch (error) {
        logFailure(error, "table-broadcast");
      }
    }
  }

  /** A tab sends nothing: its edits are requests of their own. */
  webSocketMessage() {}
  webSocketClose(socket: WorkerSocket, code: number) {
    try {
      socket.close(code === 1005 || code === 1006 ? 1000 : code);
    } catch {
      // Already closed.
    }
  }
}

const send = (socket: WorkerSocket, frame: TableFrame) => socket.send(JSON.stringify(frame));
