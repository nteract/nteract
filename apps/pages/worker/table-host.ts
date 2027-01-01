/**
 * One live table: a Durable Object of its own, so its rows, its memory and its
 * writes are apart from every Page that shows it. table-store.ts holds the
 * data; this file decides who may reach it and tells open tabs what changed.
 *
 * Access. A table belongs to one Page, its home: the content of the Project it was
 * made in, or a Page in no Project. It keeps no access list. The home's host is
 * asked what the caller may do, with their own credentials, on each request.
 * Another Page that shows the table lets its readers see it, never change it, and
 * is asked only when a request names it.
 *
 * Root. A table never leaves the Project its home is in, or its owner's Pages in no
 * Project when its home is one of those. A Page outside that root can't show it,
 * whoever asks, the owner included. The owner's Catalog says where a Page is. It is
 * asked when the table is put on a Page and again when someone reads it there, so a
 * Page that is moved out stops showing it.
 *
 * Owner. A table's owner is the owner of its home, recorded once and never
 * changed. The owner can also see every Page that shows it, and delete it.
 *
 * Life. table-lifecycle.ts says which step comes next. The owner can delete the
 * table, after a preview, whatever Pages it is on. Each Page a table is on tells
 * it when the Page is permanently deleted (`page-gone`), and its home takes the
 * table with it. Before that the Page asks what its deletion would do
 * (`leaving`), to name the table to whoever confirms. Both are answered from
 * storage alone: the Page is waiting, and its owner's Catalog may be waiting on
 * the Page.
 *
 * Writes. Access is settled first, since it waits on other objects. The write
 * itself is synchronous, so nothing comes between its check and its commit.
 * The runtime holds the answer and the broadcast until the write is durable.
 *
 * Listing. A Project names the tables on its Pages from D1 (table-index.ts), a
 * copy of this object's title and places. After each request the object compares
 * them with what D1 last took and sends what differs. No answer waits for that
 * or fails with it. One D1 didn't take is sent again from the alarm,
 * or after the next request.
 *
 * Open tabs. A socket gets the whole table, or the changes since the edit it
 * names, then each change as it lands. It is admitted for LEASE_MS and sent
 * nothing after that: the tab opens another, which is admitted again. So
 * someone whose access is removed stops seeing changes within a lease.
 */
import type { DurableObjectState, WebSocket as WorkerSocket } from "@cloudflare/workers-types";
import {
  TABLE_LIMITS,
  TABLE_MUTATION_FIELDS,
  TABLE_QUERY_FIELDS,
  TableRefusal,
  validTableId,
  type TableQuery,
} from "../shared/tables.ts";
import { TABLE_LEASE_MS, type TableFrame } from "../shared/table-frames.ts";
import { isMap } from "../model/view-record.ts";
import { validNonce } from "../model/nonce.ts";
import {
  HttpError,
  authenticate,
  errorResponse,
  json,
  logFailure,
  readJson,
  requireWrite,
} from "./auth.ts";
import { catalogIndexEpoch } from "./catalog-index.ts";
import { forwarded } from "./gateway-forward.ts";
import type { HostEnv } from "./host-env.ts";
import { fingerprint } from "./mutations.ts";
import { resolveProjectContent, type ProjectContentEnv } from "./project-content.ts";
import { validPageId } from "./registration.ts";
import { holdUntilSettled } from "./request-hold.ts";
import { serialQueue } from "./serial-queue.ts";
import { socketPair, socketUpgrade } from "./socket-upgrade.ts";
import { StateRateLimiter } from "./state-rate-limiter.ts";
import { withPagesSecrets } from "./sts-secrets.ts";
import {
  PAGE_GONE_PATH,
  PAGE_LEAVING_PATH,
  TABLE_ROWS_PATH,
  tableActor,
  type PageTableAccess,
} from "./table-access.ts";
import { deleteTableIndex, reportTablePlaces } from "./table-index.ts";
import type { TableDeletion, TableHome, TableLifeEvent } from "./table-lifecycle.ts";
import { TABLE_SLOT_PATH } from "./table-slots.ts";
import { bindingOf, checkPreviewToken, issuePreviewToken } from "./trash.ts";
import { TableStore, type Committed, type TableActor, type TableStorage } from "./table-store.ts";

/** What a caller may do. `home` is the answer of the Page the table belongs to,
 * and `via` that of the Page they named, when it shows the table. */
type Access = {
  actor: TableActor;
  canWrite: boolean;
  home: PageTableAccess | null;
  via: PageTableAccess | null;
};
type Attachment = { until: number };

/** How long the owner's Catalog may take to answer for a slot, and when the
 * alarm gives up on a create. The gap leaves no late answer to race it. */
const RESERVE_MS = 30_000;
const CREATE_MS = 120_000;
/** The wait before a slot that wasn't given back is asked for again, and before
 * a report the catalog index didn't take is sent again. */
const RELEASE_MS = 60_000;
/** Edits to one table: each person's, and everyone's together. A person's agent
 * may send 120 at once and five a second after that. */
const TABLE_RATES = Object.freeze({
  viewRate: 20,
  viewBurst: 240,
  principalRate: 5,
  principalBurst: 120,
  pageRate: 20,
  pageBurst: 240,
});

/** How long an answer about where a Page is may be used again. Everyone who opens
 * the table on one Page then costs its owner's Catalog one request. */
const ROOT_MS = 5_000;
/** The root of a Page in no Project. */
const LOOSE = "loose";

/** Pages one listing of a table's Pages names. The rest are counted. */
const PLACES_NAMED = 50;

/** Rows in one frame of a first load, and the bytes that end one early. */
const FRAME_ROWS = 500;
const FRAME_CHARS = 256 * 1024;
/** The most a table keeps of the frames it opens with. A larger one builds them
 * for each tab: many tables can share one isolate's memory. */
const WHOLE_KEPT_CHARS = 4 * 1024 * 1024;

const only = (args: Record<string, unknown>, names: readonly string[]) =>
  Object.fromEntries(
    names.flatMap((name) => (args[name] === undefined ? [] : [[name, args[name]]])),
  );
const missing = () =>
  new HttpError(
    404,
    "No live table with that table_id, or you don't have access to it. If a Page shows it to you, send that Page's page_id too.",
    "table_not_found",
  );
const deleted = () =>
  new HttpError(
    410,
    "This table was permanently deleted. It can't be brought back. Remove its block from any Page that still shows it.",
    "table_deleted",
  );
const unavailable = (message = "This table is temporarily unavailable") =>
  Object.assign(new HttpError(503, message, "table_unavailable"), { retryable: true });
const needsPageEdit = () =>
  new HttpError(403, "You need edit access to a Page to put a table on it", "table_read_only");
const outside = (inProject: boolean) =>
  new HttpError(
    403,
    inProject
      ? "This table belongs to a Project, and only Pages in that Project can show it. Make a table in this Page's Project instead."
      : "This table belongs to a Page in no Project, and only its owner's other Pages in no Project can show it. Make a table on this Page instead.",
    "table_outside_project",
  );
/** A table refusal with its status, code and details for the caller. */
export function tableRefusal(error: unknown): unknown {
  if (!(error instanceof TableRefusal)) return error;
  const { retry_after_ms: retryAfterMs, ...details } = error.details ?? {};
  return Object.assign(new HttpError(error.status, error.message, error.code), {
    ...(retryAfterMs !== undefined && { retryAfterMs }),
    ...(error.details && { details }),
  });
}

export class LiveTable {
  readonly ctx: DurableObjectState;
  env: HostEnv;
  readonly store: TableStore;
  readonly #rate = new StateRateLimiter(TABLE_RATES);
  #whole: { seq: number; frames: string[] } | undefined;
  /** Creates and the alarm, one at a time. `page-gone` never waits here. */
  readonly #queue: ReturnType<typeof serialQueue>;
  /** Where Pages were when last asked, by page_id (`#rootOf`). */
  readonly #roots = new Map<string, { until: number; root: Promise<string | null> }>();
  /** The report to the catalog index that is running, if one is. */
  #listing: Promise<void> | undefined;

  constructor(ctx: DurableObjectState, env: HostEnv) {
    this.ctx = ctx;
    this.env = env;
    this.store = new TableStore(ctx.storage as unknown as TableStorage);
    this.#queue = serialQueue(ctx, "table-queue");
  }

  get tableId(): string {
    return String(this.ctx.id.name);
  }

  fetch(request: Request): Promise<Response> {
    const work = this.#run(request)
      .catch((error) => errorResponse(tableRefusal(error), "table"))
      .finally(() => this.#list());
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
        return json(await this.#queue(() => this.#create(request, body)));
      case "/internal/table/edit":
        return json(await this.#edit(request, body));
      case "/internal/table/read":
        return json(await this.#read(request, body));
      case TABLE_ROWS_PATH:
        return this.#rows(request, body);
      case "/internal/table/place":
        return json(await this.#place(request, body));
      case "/internal/table/places":
        return json(await this.#places(request));
      case "/internal/table/delete":
        return json(await this.#delete(request, body));
      case PAGE_GONE_PATH:
      case PAGE_LEAVING_PATH:
        if (request.headers.has("authorization") || request.headers.has("cookie"))
          throw new HttpError(403, "Host only");
        if (!validPageId(body.page_id))
          throw new HttpError(400, "Invalid page_id", "invalid_table");
        return json(
          url.pathname === PAGE_GONE_PATH
            ? await this.#pageGone(body.page_id)
            : this.store.leaving(body.page_id),
        );
    }
    throw new HttpError(404, "Not found");
  }

  /** What the catalog index should hold of this table and doesn't, or undefined.
   * `mark` names it, with the index's epoch, so a new epoch reports it anew. A
   * table that is gone has no mark. */
  #unlisted(): { mark?: string; pageIds: string[] } | undefined {
    const epoch = catalogIndexEpoch(this.env);
    if (epoch === null) return undefined;
    const life = this.store.life().name;
    if (life === "live") {
      const pageIds = this.store.places().map(({ page_id }) => page_id);
      const mark = JSON.stringify([epoch, this.store.title, pageIds]);
      return mark === this.store.listed ? undefined : { mark, pageIds };
    }
    const owed = (life === "releasing" || life === "deleted") && this.store.listed !== undefined;
    return owed ? { pageIds: [] } : undefined;
  }

  /** Bring the catalog index up to date, one report at a time and never thrown. */
  #list() {
    try {
      if (!this.#listing && this.#unlisted()) this.#listing = this.#settleListing();
      if (this.#listing) holdUntilSettled(this.ctx, this.#listing);
      return this.#listing;
    } catch (error) {
      logFailure(error, "table-index");
      return undefined;
    }
  }
  /** Report until D1 holds what the table says now: it can change meanwhile. */
  async #settleListing() {
    try {
      for (let next = this.#unlisted(); next; next = this.#unlisted()) {
        const { mark, pageIds } = next;
        const landed = pageIds.length
          ? await reportTablePlaces(this.env, this.ctx, {
              tableId: this.tableId,
              title: this.store.title,
              home: this.store.homeProject ?? this.store.home,
              pageIds,
            })
          : await deleteTableIndex(this.env, this.ctx, this.tableId);
        if (!landed) return void (await this.ctx.storage.setAlarm(Date.now() + RELEASE_MS));
        // A table deleted meanwhile still owes its deletion.
        if (!mark || this.store.exists()) this.store.listed = mark;
      }
      // Nothing is owed to the Catalog either, so nothing is left for the alarm.
      if (this.store.life().name === "deleted") await this.ctx.storage.deleteAlarm();
    } catch (error) {
      logFailure(error, "table-index");
    } finally {
      this.#listing = undefined;
    }
  }

  /** The caller, for the few answers no Page can give. Checked as the Page
   * hosts check it, on the same route. */
  identify(request: Request) {
    return authenticate(forwarded(request, "/internal/table-access", {}), this.env);
  }

  /** What `pageId`'s host gives the caller, or null for a refusal. With `hold`
   * the Page records the table when the caller may edit the Page. */
  async #ask(request: Request, pageId: string, hold = false): Promise<PageTableAccess | null> {
    const response = await this.env.PAGES.getByName(pageId).fetch(
      forwarded(request, "/internal/table-access", {
        page_id: pageId,
        table_id: this.tableId,
        ...(hold && { hold }),
      }),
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
    if (response.status >= 500 || response.status === 429) throw unavailable();
    return null;
  }

  /** The root a Page is in: its Project's id, or LOOSE. Null for a Page that isn't
   * the table owner's, which their Catalog doesn't have. */
  async #locate(pageId: string): Promise<string | null> {
    const response = await this.env.CATALOGS.getByName(String(this.#owner)).fetch(
      new Request("https://pages.internal/internal/location", {
        method: "POST",
        body: JSON.stringify({ page_id: pageId }),
      }),
    );
    const location: unknown = await response.json().catch(() => undefined);
    if (response.status === 404) return null;
    if (!response.ok || !isMap(location)) throw unavailable();
    // A Page whose place can't be worked out is in no root.
    if (location.complete !== true) return null;
    return typeof location.space_id === "string" ? location.space_id : LOOSE;
  }
  #rootOf(pageId: string): Promise<string | null> {
    const now = Date.now();
    const held = this.#roots.get(pageId);
    if (held && held.until > now) return held.root;
    for (const [id, { until }] of this.#roots) if (until <= now) this.#roots.delete(id);
    const root = this.#locate(pageId);
    const entry = { until: now + ROOT_MS, root };
    this.#roots.set(pageId, entry);
    root.catch(() => {
      if (this.#roots.get(pageId) === entry) this.#roots.delete(pageId);
    });
    return root;
  }
  /** Whether `pageId` is in the table's root, and so may show it. */
  async #inRoot(pageId: string): Promise<boolean> {
    const { home, homeProject } = this.store;
    const [root, page] = await Promise.all([
      homeProject ?? this.#rootOf(home),
      this.#rootOf(pageId),
    ]);
    return page !== null && page === root;
  }

  /** What the caller may do. The table belongs to one Page, its home, and has that
   * Page's people. Another Page in its root that shows it lets its readers see it,
   * and only the one they name (`hint`) is asked. */
  async #access(
    request: Request,
    { hint, need }: { hint?: unknown; need: "read" | "write" },
  ): Promise<Access> {
    if (!this.store.exists()) throw await this.#absent(request, hint);
    const { home: homeId } = this.store;
    const shown = hint !== homeId && this.store.isOn(hint);
    let failure: unknown;
    const settle = <T>(answer: Promise<T>) =>
      answer.catch((error) => {
        if (error instanceof HttpError && error.status === 401) throw error;
        failure ??= error;
        return null;
      });
    const [home, page, inRoot] = await Promise.all([
      settle(this.#ask(request, homeId)),
      shown ? settle(this.#ask(request, hint as string)) : null,
      shown ? settle(this.#inRoot(hint as string)) : null,
    ]);
    const via = inRoot ? page : null;
    let access: Access | undefined;
    if (home) access = { actor: home.actor, canWrite: home.can_write, home, via };
    else if (via?.shows) access = { actor: via.actor, canWrite: false, home, via };
    else {
      const identity = await this.identify(request);
      if (identity.principal === this.#owner)
        access = { actor: tableActor(identity), canWrite: false, home, via };
    }
    // The table may have been deleted while the Pages answered. From here to a
    // read or a write nothing waits.
    if (!this.store.exists()) throw access ? this.#lost() : missing();
    if (failure && (!access || (need === "write" && !access.canWrite))) throw failure;
    if (!access) throw missing();
    if (need === "write" && !access.canWrite)
      throw new HttpError(403, "You can read this table but not change it", "table_read_only");
    return access;
  }

  get #owner(): string | undefined {
    const life = this.store.life();
    return "owner" in life ? life.owner : undefined;
  }
  /** The owner's deletion of the table, once there has been one. */
  get #deletion(): TableDeletion | undefined {
    const life = this.store.life();
    return "deletion" in life ? life.deletion : undefined;
  }

  /** What to tell someone who could open the table a moment ago. */
  #lost() {
    return this.#deletion ? deleted() : missing();
  }
  /** Why there is no table here. Only its owner, and those who could open it when
   * it was deleted, are told that it was. */
  async #absent(request: Request, hint: unknown): Promise<unknown> {
    const deletion = this.#deletion;
    if (!deletion) return missing();
    const identity = await this.identify(request);
    if (identity.principal === deletion.owner) return deleted();
    let failure: unknown;
    const [home, ...shown] = deletion.pages;
    for (const pageId of [home, ...shown.filter((id) => id === hint)])
      try {
        if (await this.#ask(request, pageId)) return deleted();
      } catch (error) {
        failure ??= error;
      }
    return failure ?? missing();
  }

  #receipt = async (
    request: Request,
    args: Record<string, unknown>,
    actor: TableActor,
    keepPageId = false,
  ) => {
    if (args.nonce === undefined) return undefined;
    if (!validNonce(args.nonce))
      throw new HttpError(400, "nonce must be 1–128 characters", "invalid_nonce");
    const { nonce, page_id, ...rest } = args;
    if (keepPageId && page_id !== undefined) (rest as Record<string, unknown>).page_id = page_id;
    return {
      key: `${actor.principal}\0${nonce}`,
      digest: await fingerprint(new URL(request.url).pathname, rest, {
        principal: actor.principal,
      }),
    };
  };

  /** Where a table made on `page` belongs: the Page's Project, for someone who can
   * edit the Project, or else the Page. The owner's
   * Catalog says which Project the Page is in, and only someone who can edit that
   * Project gets anything by it. */
  async #homeFor(request: Request, page: PageTableAccess): Promise<TableHome> {
    const answer = await this.env.CATALOGS.getByName(page.owner).fetch(
      new Request("https://pages.internal/internal/location", {
        method: "POST",
        body: JSON.stringify({ page_id: page.page_id }),
      }),
    );
    const location: unknown = await answer.json().catch(() => undefined);
    if (!answer.ok && answer.status !== 404) throw unavailable();
    if (!answer.ok || !isMap(location) || typeof location.space_id !== "string")
      return { page_id: page.page_id };
    const { space_id: project_id } = location;
    const { page_id: content } = await resolveProjectContent(
      this.env as unknown as ProjectContentEnv,
      { project_id },
      AbortSignal.timeout(RESERVE_MS),
    );
    const project = content === page.page_id ? page : await this.#ask(request, String(content));
    return project?.can_write
      ? { page_id: String(content), project_id }
      : { page_id: page.page_id };
  }

  /** The first write. `page_id` names the Page it is made on, which shows it. The
   * table takes its owner, and its slot, from the Page it belongs to. */
  async #create(request: Request, args: Record<string, unknown>) {
    if (!validTableId(this.tableId)) throw missing();
    const pageId = args.page_id;
    if (!validPageId(pageId)) throw new HttpError(400, "Invalid page_id", "invalid_table");
    const page = await this.#ask(request, pageId);
    if (!page) throw needsPageEdit();
    if (!page.can_write)
      throw new HttpError(403, "You can read this Page but not change it", "table_read_only");
    const { page_limit: limit, ...sent } = args;
    const receipt = await this.#receipt(request, sent, page.actor, true);
    if (!receipt) throw new HttpError(400, "nonce is required", "invalid_nonce");
    const life = this.store.life();
    if (life.name === "live") {
      let answered: Committed | undefined;
      try {
        answered = this.store.receipt(receipt);
      } catch (error) {
        if (!(error instanceof TableRefusal)) throw error;
      }
      if (!answered) {
        // Receipts written before page_id joined the digest replay only for
        // the Page the table belongs to, never for somewhere new.
        let legacy: Committed | undefined;
        const legacyReceipt = await this.#receipt(request, sent, page.actor);
        if (legacyReceipt) {
          try {
            legacy = this.store.receipt(legacyReceipt);
          } catch (error) {
            if (!(error instanceof TableRefusal)) throw error;
          }
        }
        if (legacy && pageId === this.store.home) return this.#answer(legacy);
        throw new HttpError(409, "That table exists already", "nonce_conflict");
      }
      await this.#show(request, pageId);
      return this.#answer(answered);
    }
    if (life.name === "deleted" || (life.name === "releasing" && life.gone))
      throw new HttpError(
        410,
        "This table was permanently deleted. Send a new nonce to make another.",
        "table_deleted",
      );
    if (args.title === undefined || args.columns === undefined)
      throw new HttpError(
        400,
        "A new table needs a title and columns. To change a table, name its table_id.",
        "invalid_table",
      );
    const edit = { table_id: this.tableId, ...only(args, TABLE_MUTATION_FIELDS) };
    const by = { actor: page.actor, at: Date.now(), receipt };
    this.store.prepare();
    // A refused edit is refused before anything is reserved for it.
    this.store.rehearse(edit, by);

    // A Project child's request Page can differ from the table's home.
    const { name: _name, ...begun } = life;
    if (
      "page_id" in begun &&
      (begun.digest !== undefined
        ? begun.digest !== receipt.digest
        : begun.page_id !== args.page_id)
    )
      throw new HttpError(409, "That nonce was used for a different Page", "nonce_conflict");
    const belongs = "page_id" in begun ? (begun as TableHome) : await this.#homeFor(request, page);
    const home =
      belongs.page_id === page.page_id ? page : await this.#ask(request, belongs.page_id);
    if (!home?.can_write) throw needsPageEdit();
    const own = home.actor.principal === home.owner;
    let committed: Committed | undefined;
    // Armed before the step it backs, here and below. One with nothing to do
    // does nothing.
    await this.ctx.storage.setAlarm(Date.now() + CREATE_MS);
    let step = this.store.step({
      type: "create",
      claim: crypto.randomUUID(),
      owner: home.owner,
      page_id: belongs.page_id,
      digest: receipt.digest,
      ...(belongs.project_id && { project_id: belongs.project_id }),
    });
    if (step.rejected === "releasing") throw unavailable("This table is being cleared. Try again.");
    if (step.rejected)
      throw new HttpError(409, "This nonce was used for a different request", "nonce_conflict");
    // An answer a deletion got ahead of is refused by the state it left.
    const next = (event: TableLifeEvent, write?: () => void) => {
      step = this.store.step(event, write);
      if (step.rejected) throw needsPageEdit();
    };
    while (!committed) {
      const [effect] = step.effects;
      if (effect?.type === "reserve") {
        const refused = await this.#reserve({ limit: own ? limit : undefined, own });
        if (refused) {
          next({ type: "refused" });
          await this.ctx.storage.deleteAlarm();
          throw refused;
        }
        next({ type: "reserved" });
      } else if (effect?.type === "hold") {
        const held = await this.#ask(request, home.page_id, true);
        if (!held?.can_write) {
          // The create's own alarm backs this release.
          next({ type: "unheld" });
          this.#release();
          throw needsPageEdit();
        }
        next({ type: "held" }, () => {
          committed = this.store.open(belongs, edit, by);
        });
      } else throw new Error("A table's create stopped halfway");
    }
    await this.ctx.storage.deleteAlarm();
    await this.#show(request, pageId);
    return this.#answer(committed);
  }

  /** Put the table on a Page the caller can edit. Its readers can then see it for as
   * long as the Page's content has a dataframe or a view that reads it. */
  async #show(request: Request, pageId: string) {
    if (this.store.isOn(pageId)) return;
    this.store.hold(pageId, Date.now());
    try {
      const page = await this.#ask(request, pageId, true);
      if (!page?.can_write) throw needsPageEdit();
    } catch (error) {
      this.store.unhold(pageId);
      throw error;
    }
    // Deleted, or the Page was, while it answered.
    if (!this.store.placed(pageId)) throw this.#lost();
  }

  /** Ask the owner's Catalog for a slot. Returns its refusal, and throws when it
   * didn't say, since it may hold one. */
  async #reserve({ limit, own }: { limit: unknown; own: boolean }): Promise<Error | undefined> {
    const { response, body } = await this.#slot({
      action: "reserve",
      before: Date.now() + RESERVE_MS,
      own,
      ...(typeof limit === "number" && { limit }),
    });
    if (response.ok) return undefined;
    if (response.status !== 409 || typeof body.code !== "string") throw unavailable();
    return Object.assign(new HttpError(409, String(body.error), body.code), {
      details: { limit: body.limit, count: body.count },
    });
  }

  async #slot(fields: Record<string, unknown>) {
    const life = this.store.life();
    if (!("claim" in life)) throw new Error("This table holds no slot");
    const response = await this.env.CATALOGS.getByName(life.owner).fetch(
      new Request(`https://pages.internal${TABLE_SLOT_PATH}`, {
        method: "POST",
        body: JSON.stringify({ table_id: this.tableId, claim: life.claim, ...fields }),
      }),
    );
    const body: unknown = await response.json().catch(() => undefined);
    return { response, claim: life.claim, body: isMap(body) ? body : {} };
  }

  /** Give the slot back. An alarm is armed already, so it happens however this
   * ends. Nobody waits for the Catalog: it may be waiting for whoever asked. */
  #release() {
    holdUntilSettled(
      this.ctx,
      this.#settleRelease().catch((error) => logFailure(error, "table-release")),
    );
  }
  async #settleRelease() {
    if (this.store.life().name !== "releasing") return;
    const { response, claim } = await this.#slot({ action: "release" });
    if (!response.ok) throw new Error(`The Catalog kept a table's slot: ${response.status}`);
    // The alarm stays while the catalog index is still to be told.
    if (!this.store.step({ type: "released", claim }).rejected && !this.#unlisted())
      await this.ctx.storage.deleteAlarm();
  }

  /** The object's alarm: finish what a create or a deletion left, and what the
   * catalog index didn't take. */
  async alarm() {
    this.env = await withPagesSecrets(this.env);
    try {
      await this.#queue(async () => {
        if (!["creating", "releasing"].includes(this.store.life().name)) return;
        await this.ctx.storage.setAlarm(Date.now() + RELEASE_MS);
        this.store.step({ type: "expired" });
        await this.#settleRelease().catch((error) => logFailure(error, "table-release"));
      });
    } finally {
      await this.#list();
    }
  }

  /** A Page this table may be on was permanently deleted. */
  async #pageGone(pageId: string) {
    if (this.store.exists()) await this.ctx.storage.setAlarm(Date.now() + RELEASE_MS);
    if (this.store.pageGone(pageId)) this.#ended();
    else this.#readmit();
    return { ok: true };
  }

  /** The owner deletes the table for good, with everything in it. `preview` names
   * it and gives a token, and `confirm` takes that token back. Any credential of
   * theirs that may write can, as for a Page. An edit to the rows between the two
   * doesn't matter, or a table that agents keep writing to could never be
   * deleted. A new title or another Page does. */
  async #delete(request: Request, args: Record<string, unknown>) {
    const { action, preview_token: token } = args;
    if (action !== "preview" && action !== "confirm")
      throw new HttpError(400, "action must be preview or confirm", "invalid_table");
    const identity = await this.identify(request);
    const receipt =
      action === "confirm" ? await this.#receipt(request, args, tableActor(identity)) : undefined;
    /** The answer this same request got, if it is the one that deleted it. */
    const answered = () => {
      const deletion = this.#deletion;
      if (!receipt || deletion?.key !== receipt.key) return undefined;
      if (deletion.digest !== receipt.digest)
        throw new HttpError(409, "This nonce was used for a different request", "nonce_conflict");
      return { ok: true, table_id: this.tableId, deleted: true };
    };
    const before = answered();
    if (before) return before;
    if (!this.store.exists()) throw await this.#absent(request, undefined);
    if (identity.principal !== this.#owner) {
      await this.#access(request, { need: "read" });
      throw new HttpError(
        403,
        "Only this table's owner can delete it. Ask them.",
        "table_delete_forbidden",
      );
    }
    requireWrite(identity);
    const { store } = this;
    const facts = () =>
      JSON.stringify({
        table: this.tableId,
        principal: identity.principal,
        title: store.title,
        pages: store
          .places()
          .map(({ page_id }) => page_id)
          .sort(),
      });
    const shown = facts();
    if (action === "preview") {
      const about = {
        table_id: this.tableId,
        title: store.title,
        row_count: store.rowCount,
        page_count: store.places().length,
      };
      const binding = await bindingOf(shown);
      if (!store.exists()) throw this.#lost();
      const issued = await issuePreviewToken(store.secrets, binding);
      if (!store.exists()) throw this.#lost();
      return { ...about, ...issued };
    }
    if (!receipt) throw new HttpError(400, "nonce is required", "invalid_nonce");
    if (typeof token !== "string")
      throw new HttpError(
        400,
        "Call with action preview, then confirm with its unchanged preview_token",
        "purge_preview_required",
      );
    const binding = await bindingOf(shown);
    const sinceBinding = answered();
    if (sinceBinding) return sinceBinding;
    if (!store.exists()) throw this.#lost();
    const checked = await checkPreviewToken(store.secrets, binding, token);
    if (checked === "valid") await this.ctx.storage.setAlarm(Date.now() + RELEASE_MS);
    // From here nothing waits. The same request may have landed meanwhile.
    const since = answered();
    if (since) return since;
    if (!store.exists()) throw this.#lost();
    if (checked !== "valid" || facts() !== shown)
      throw new HttpError(
        409,
        checked === "expired"
          ? "preview_token expired. Preview the deletion again."
          : checked === "invalid"
            ? "Invalid preview_token. Preview the deletion again."
            : "This table's title or the Pages it is on changed after the preview. Preview the deletion again.",
        "purge_preview_invalid",
      );
    store.remove({ owner: identity.principal, ...receipt });
    this.#ended();
    return { ok: true, table_id: this.tableId, deleted: true };
  }

  /** The table is gone: tell every open tab, and give the slot back. */
  #ended() {
    const now = Date.now();
    for (const socket of this.ctx.getWebSockets()) {
      const held = socket.deserializeAttachment() as Attachment | null;
      try {
        if (held && held.until > now) send(socket, { t: "deleted" });
        socket.close(4410, "deleted");
      } catch (error) {
        logFailure(error, "table-deleted");
      }
    }
    this.#release();
  }

  async #edit(request: Request, args: Record<string, unknown>) {
    const { actor } = await this.#access(request, { hint: args.page_id, need: "write" });
    const receipt = await this.#receipt(request, args, actor);
    // Working out the receipt waited, so the table is looked at again.
    if (!this.store.exists()) throw this.#lost();
    const answered = receipt && this.store.receipt(receipt);
    if (answered) return this.#answer(answered);
    if (this.#rate.charge(actor.principal, this.tableId))
      throw Object.assign(
        new HttpError(
          429,
          "Too many edits to this table at once. Wait retry_after_ms, then send it again. One edit can hold up to 2,000 rows.",
          "table_rate_limited",
        ),
        { retryAfterMs: this.#rate.retryAfterMs(actor.principal, this.tableId) },
      );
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

  /** Every row, for the gateway to encode (table-columnar.ts). The cells are
   * stored as JSON, so they go out as they are. A caller who holds the last edit
   * already, by its `known` seq, gets no rows. */
  async #rows(request: Request, { known, page_id: hint }: Record<string, unknown>) {
    await this.#access(request, { hint, need: "read" });
    const { store } = this;
    if (Array.isArray(known) && known.includes(store.seq)) return json({ seq: store.seq });
    if (store.bytes > TABLE_LIMITS.wholeBytes)
      throw new HttpError(
        413,
        `This table is over ${TABLE_LIMITS.wholeBytes / 2 ** 20} MiB, too large to read whole. Read it in parts with read_table.`,
        "table_too_large",
      );
    const about = { seq: store.seq, title: store.title, columns: store.columns() };
    return new Response(`${JSON.stringify(about).slice(0, -1)},"rows":[${store.rowsJson()}]}`, {
      headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
    });
  }

  async #read(request: Request, args: Record<string, unknown>) {
    const { canWrite } = await this.#access(request, { hint: args.page_id, need: "read" });
    const { store } = this;
    const about = { table_id: this.tableId, seq: store.seq, can_write: canWrite };
    if (args.describe === true)
      return {
        ...about,
        title: store.title,
        ...(args.page_id === store.home && { belongs_here: true }),
        row_count: store.rowCount,
        columns: store.columns().map(({ id, name, type }) => ({ column_id: id, name, type })),
      };
    if (args.history !== undefined) {
      if (!Number.isInteger(args.history) || Number(args.history) < 1 || Number(args.history) > 200)
        throw new HttpError(400, "history is a whole number from 1 to 200", "invalid_table");
      return {
        ...about,
        title: store.title,
        history: store.history(Number(args.history), { gone: canWrite }),
      };
    }
    return { ...about, ...store.query(only(args, TABLE_QUERY_FIELDS) as TableQuery) };
  }

  /** Show the table on a Page of its root, or stop. Showing it takes edit access to
   * both, and stopping takes edit access to either. `check` answers as showing it would, and
   * changes nothing. */
  async #place(request: Request, args: Record<string, unknown>) {
    const { on } = args;
    if (!validPageId(on)) throw new HttpError(400, "Invalid page_id", "invalid_table");
    const done = { ok: true, table_id: this.tableId };
    if (args.remove === true) {
      const page = this.store.exists() && this.store.isOn(on) ? await this.#ask(request, on) : null;
      if (!page?.can_write) await this.#access(request, { need: "write" });
      if (on === this.store.home) return { ...done, home: true };
      this.store.unplace(on);
      this.#readmit();
      return done;
    }
    const { home, via, canWrite } = await this.#access(request, { hint: on, need: "read" });
    // Where it is shown already, a second node shows nothing new.
    if ((on === this.store.home && home) || via?.shows) return done;
    if (!canWrite)
      throw new HttpError(
        403,
        "You can see this table but not change it, so you can't show it on another Page. Ask someone who can edit it.",
        "table_read_only",
      );
    // Before its root, or this would say where a Page they can't open is.
    if (!(via ?? (await this.#ask(request, on)))?.can_write) throw needsPageEdit();
    this.#roots.clear();
    if (!(await this.#inRoot(on)))
      throw outside(!!this.store.homeProject || (await this.#rootOf(this.store.home)) !== LOOSE);
    if (args.check !== true) await this.#show(request, on);
    return done;
  }

  /** Where the table belongs, and the Pages that show it. Its owner gets each one,
   * without the title of a Page they can't open. Anyone else gets those they can
   * open, and a count. */
  async #places(request: Request) {
    const { actor, canWrite, home } = await this.#access(request, { need: "read" });
    const owner = actor.principal === this.#owner;
    const { home: homeId } = this.store;
    const all = this.store.places();
    const pages = await Promise.all(
      all.slice(0, PLACES_NAMED).map(async ({ page_id, at }) => {
        const page =
          page_id === homeId ? home : await this.#ask(request, page_id).catch(() => null);
        return {
          page_id,
          placed_at: at,
          title: page?.title ?? null,
          project_id:
            page_id === homeId
              ? this.store.homeProject
              : page?.project_content
                ? page.project_id
                : null,
          ...(page_id === homeId && { home: true }),
        };
      }),
    );
    const places = owner ? pages : pages.filter(({ title }) => title !== null);
    return { can_write: canWrite, owner, places, hidden: all.length - places.length };
  }

  /** Open a tab's feed. A refusal is sent on the socket, since a browser hides
   * the status of a refused upgrade. */
  async #open(request: Request, url: URL): Promise<Response> {
    const { 0: client, 1: socket } = socketPair();
    const hint = url.searchParams.get("page");
    let access: Access;
    try {
      access = await this.#access(request, { hint, need: "read" });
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
    const owner = access.actor.principal === this.#owner;
    this.ctx.acceptWebSocket(socket);
    socket.serializeAttachment({ until: Date.now() + TABLE_LEASE_MS } satisfies Attachment);
    const since = store.since(Number(url.searchParams.get("since") ?? Number.NaN));
    send(socket, {
      t: "hello",
      seq: store.seq,
      can_write: access.canWrite,
      owner,
      can_open: !!access.home || owner,
      // Of a Page they can't open, or one outside the root, it isn't.
      placed: !hint || hint === store.home || !!access.via,
      resumed: !!since,
    });
    if (since) send(socket, { t: "missed", seq: store.seq, change: since });
    else for (const frame of this.#wholeTable()) socket.send(frame);
    send(socket, { t: "ready", seq: store.seq });
    return socketUpgrade(client);
  }

  /** The frames that send the table whole. Everyone who opens it at one `seq` gets
   * the same ones, so a small enough set is kept for the next. */
  #wholeTable(): string[] {
    const { store } = this;
    if (this.#whole?.seq === store.seq) return this.#whole.frames;
    const frames = [frameText({ t: "table", title: store.title, columns: store.columns() })];
    let rows: Extract<TableFrame, { t: "rows" }>["rows"] = [];
    let chars = 0;
    const flush = () => {
      if (rows.length) frames.push(frameText({ t: "rows", rows }));
      rows = [];
      chars = 0;
    };
    for (const { id, position, cells } of store.rows()) {
      rows.push([id, position, cells]);
      for (const value of Object.values(cells)) chars += String(value).length + 16;
      if (rows.length >= FRAME_ROWS || chars >= FRAME_CHARS) flush();
    }
    flush();
    const size = frames.reduce((sum, { length }) => sum + length, 0);
    this.#whole = size <= WHOLE_KEPT_CHARS ? { seq: store.seq, frames } : undefined;
    return frames;
  }

  #broadcast({ seq, forward }: Committed) {
    if (!forward) return;
    // Those frames are of the version before.
    this.#whole = undefined;
    const frame = frameText({ t: "change", seq, change: forward });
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

  /** Who may see the table changed. Every tab opens its next socket now, and is
   * admitted again or refused, instead of when its lease ends. */
  #readmit() {
    for (const socket of this.ctx.getWebSockets())
      try {
        socket.close(4408, "lease");
      } catch (error) {
        logFailure(error, "table-readmit");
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

const frameText = (frame: TableFrame) => JSON.stringify(frame);
const send = (socket: WorkerSocket, frame: TableFrame) => socket.send(frameText(frame));
