/**
 * One live table: a Durable Object of its own, so its rows, its memory and its
 * writes are apart from every Page that shows it. table-store.ts holds the
 * data; this file decides who may reach it and tells open tabs what changed.
 *
 * Access. A table has no access list. It is on one to twenty Pages, and a caller
 * has the most access any of those gives them, asked of that Page's host with the
 * caller's own credentials on each request.
 *
 * Owner. A table's owner is the owner of the Page it was made on, recorded once
 * and never changed: whoever makes a table on someone's Page makes it theirs, as
 * with a Page added to a Project. Putting a table on another Page gives that
 * Page's people the table, so only the owner may, with a credential that may
 * share. The owner can also see every Page it is on, take it off any, and read
 * it when they can open none of them. Writing still takes a Page they can edit.
 *
 * Life. table-lifecycle.ts says which step comes next. The owner can delete the
 * table, after a preview, whatever Pages it is on. Each Page a table is on tells
 * it when the Page is permanently deleted (`page-gone`), and the last one takes
 * the table with it. Before that the Page asks what its deletion would do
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
  maySharePages,
  readJson,
  requireWrite,
} from "./auth.ts";
import { catalogIndexEpoch } from "./catalog-index.ts";
import { forwarded } from "./gateway-forward.ts";
import type { HostEnv } from "./host-env.ts";
import { fingerprint } from "./mutations.ts";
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
  type LeavingMark,
  type PageTableAccess,
} from "./table-access.ts";
import { deleteTableIndex, reportTablePlaces } from "./table-index.ts";
import type { TableDeletion, TableLifeEvent } from "./table-lifecycle.ts";
import { TABLE_SLOT_PATH } from "./table-slots.ts";
import { bindingOf, checkPreviewToken, issuePreviewToken } from "./trash.ts";
import { TableStore, type Committed, type TableActor, type TableStorage } from "./table-store.ts";

type Access = { actor: TableActor; canWrite: boolean; pages: Map<string, PageTableAccess> };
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
const leavingMark = (mark: unknown): LeavingMark =>
  mark === "leave" || mark === "stay" ? mark : "look";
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
  readonly #rate = new StateRateLimiter(TABLE_RATES);
  /** Creates and the alarm, one at a time. `page-gone` never waits here. */
  readonly #queue: ReturnType<typeof serialQueue>;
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
        return json(await this.#places(request, body));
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
            : this.store.leaving(body.page_id, Date.now(), leavingMark(body.mark)),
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
        ...(hold && { hold: this.tableId }),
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

  /** Ask the caller's Page first. Only discover other grants if the caller
   * needs them. A places listing needs every answer, even for an editor. */
  async #access(
    request: Request,
    { hint, need }: { hint?: unknown; need: "read" | "write" | "capability" | "places" },
  ): Promise<Access> {
    if (!this.store.exists()) throw await this.#absent(request, hint);
    const remaining = new Set(this.store.places().map(({ page_id }) => page_id));
    const pages = new Map<string, PageTableAccess>();
    let failure: unknown;
    let access: Access | undefined;
    const ask = async (pageId: string) => {
      try {
        return await this.#ask(request, pageId);
      } catch (error) {
        if (error instanceof HttpError && error.status === 401) throw error;
        failure ??= error;
        return null;
      }
    };
    const record = (pageId: string, answer: PageTableAccess | null) => {
      if (!answer) return;
      pages.set(pageId, answer);
      if (!access || (!access.canWrite && answer.can_write))
        access = { actor: answer.actor, canWrite: answer.can_write, pages };
    };
    if (typeof hint === "string" && remaining.delete(hint)) record(hint, await ask(hint));
    if (!access || need === "places" || (need !== "read" && !access.canWrite)) {
      // Only a pure read can finish before the other Pages answer. Keep late
      // replies out of the returned access map.
      const first = need === "read" ? Promise.withResolvers<PageTableAccess[]>() : null;
      const all = Promise.all(
        [...remaining].map(async (id) => {
          const answer = await ask(id);
          if (answer) first?.resolve([answer]);
          return answer;
        }),
      );
      const answers = first ? await Promise.race([first.promise, all]) : await all;
      for (const answer of answers) if (answer) record(answer.page_id, answer);
    }
    if (!access) {
      const identity = await this.identify(request);
      if (identity.principal === this.#owner)
        access = { actor: tableActor(identity), canWrite: false, pages };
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
  /** Why there is no table here. Only its owner, and those who can open a Page
   * it was on when it was deleted, are told that it was. */
  async #absent(request: Request, hint: unknown): Promise<unknown> {
    const deletion = this.#deletion;
    if (!deletion) return missing();
    const identity = await this.identify(request);
    if (identity.principal === deletion.owner) return deleted();
    let failure: unknown;
    const pages = deletion.pages;
    for (const pageId of new Set([...pages.filter((id) => id === hint), ...pages]))
      try {
        if (await this.#ask(request, pageId)) return deleted();
      } catch (error) {
        failure ??= error;
      }
    return failure ?? missing();
  }

  /** Refuse anyone but the owner, and a credential of theirs that may not
   * change who has access (auth.ts maySharePages). The tool this is asked
   * through needs only write scope, so the refusal isn't the scope challenge
   * requireSharing gives: reconnecting for that tool's scopes wouldn't help. */
  async #requireOwner(request: Request) {
    const identity = await this.identify(request);
    if (identity.principal !== this.#owner)
      throw new HttpError(
        403,
        "Only this table's owner can change which Pages it is on. Ask them, or make a new table on your Page.",
        "table_share_forbidden",
      );
    requireWrite(identity);
    if (!maySharePages(identity))
      throw new HttpError(
        403,
        "Putting a table on another Page shares it, and this credential can't manage sharing. Ask the person to open that Page and choose Share with this Page on the table, or to connect this client with OAuth and allow sharing.",
        "sharing_not_allowed",
      );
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

  /** The first write. `page_id` names the Page it is made on, whose owner the
   * table belongs to and takes its slot from. */
  async #create(request: Request, args: Record<string, unknown>) {
    if (!validTableId(this.tableId)) throw missing();
    const pageId = args.page_id;
    if (!validPageId(pageId)) throw new HttpError(400, "Invalid page_id", "invalid_table");
    const page = await this.#ask(request, pageId);
    if (!page) throw needsPageEdit();
    if (!page.can_write)
      throw new HttpError(403, "You can read this Page but not change it", "table_read_only");
    const { page_limit: limit, ...sent } = args;
    const receipt = await this.#receipt(request, sent, page.actor);
    if (!receipt) throw new HttpError(400, "nonce is required", "invalid_nonce");
    const life = this.store.life();
    if (life.name === "live") {
      const answered = this.store.receipt(receipt);
      if (answered) return this.#answer(answered);
      throw new HttpError(409, "That table exists already", "nonce_conflict");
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

    const own = page.actor.principal === page.owner;
    let committed: Committed | undefined;
    // Armed before the step it backs, here and below. One with nothing to do
    // does nothing.
    await this.ctx.storage.setAlarm(Date.now() + CREATE_MS);
    let step = this.store.step({
      type: "create",
      claim: crypto.randomUUID(),
      owner: page.owner,
      page_id: pageId,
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
        const held = await this.#ask(request, pageId, true);
        if (!held?.can_write) {
          // The create's own alarm backs this release.
          next({ type: "unheld" });
          this.#release();
          throw needsPageEdit();
        }
        next({ type: "held" }, () => {
          committed = this.store.open(pageId, edit, by);
        });
      } else throw new Error("A table's create stopped halfway");
    }
    await this.ctx.storage.deleteAlarm();
    return this.#answer(committed);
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

  /** Every row, for the gateway to encode (table-columnar.ts). The cells are
   * stored as JSON, so they go out as they are. A caller who holds the last edit
   * already, by its `known` seq, gets no rows. */
  async #rows(request: Request, { known }: Record<string, unknown>) {
    await this.#access(request, { need: "read" });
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
    const stopOnRead = args.stopOnRead === true;
    const { canWrite } = await this.#access(request, {
      hint: args.page_id,
      need: stopOnRead ? "read" : "capability",
    });
    const { store } = this;
    // A readable Page doesn't rule out write access through another Page.
    const about = {
      table_id: this.tableId,
      seq: store.seq,
      ...((!stopOnRead || canWrite || store.places().length === 1) && { can_write: canWrite }),
    };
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
      return {
        ...about,
        title: store.title,
        history: store.history(Number(args.history), { gone: canWrite }),
      };
    }
    return { ...about, ...store.query(only(args, TABLE_QUERY_FIELDS) as TableQuery) };
  }

  /** Put the table on a Page, or take it off one. Only the owner may, and
   * putting it on takes edit access to the Page too. `check` answers as putting
   * it on would, and changes nothing. */
  async #place(request: Request, args: Record<string, unknown>) {
    const { on } = args;
    if (!validPageId(on)) throw new HttpError(400, "Invalid page_id", "invalid_table");
    const { pages } = await this.#access(request, { hint: args.page_id, need: "read" });
    const done = { ok: true, table_id: this.tableId };
    // Where the table already is, a second node shares nothing new. Only someone
    // who can open that Page is told it is there.
    if (
      args.remove !== true &&
      this.store.isOn(on) &&
      (pages.has(on) || (await this.#ask(request, on)))
    )
      return done;
    await this.#requireOwner(request);
    if (!this.store.exists()) throw this.#lost();
    if (args.remove === true) {
      this.store.unplace(on, Date.now());
      this.#readmit();
      return done;
    }
    const check = args.check === true;
    this.store.hold(on, Date.now(), check);
    try {
      const page = await this.#ask(request, on, !check);
      if (!page?.can_write) throw needsPageEdit();
    } catch (error) {
      if (!check) this.store.unhold(on);
      throw error;
    }
    // Deleted, or the Page was, while it answered.
    if (!check && !this.store.placed(on)) throw this.#lost();
    return done;
  }

  /** The Pages it is on. The owner gets each one, without the title of a Page
   * they can't open. Anyone else gets those they can open, and a count. */
  async #places(request: Request, args: Record<string, unknown>) {
    const { actor, canWrite, pages } = await this.#access(request, {
      hint: args.page_id,
      need: "places",
    });
    const owns = actor.principal === this.#owner;
    const answers = this.store.places().map(({ page_id, at }) => {
      const page = pages.get(page_id);
      return {
        page_id,
        placed_at: at,
        title: page?.title ?? null,
        project_id: page?.project_content ? page.project_id : null,
      };
    });
    const places = owns ? answers : answers.filter(({ title }) => title !== null);
    return {
      can_write: canWrite,
      can_share: owns,
      places,
      hidden: answers.length - places.length,
    };
  }

  /** Open a tab's feed. A refusal is sent on the socket, since a browser hides
   * the status of a refused upgrade. */
  async #open(request: Request, url: URL): Promise<Response> {
    const { 0: client, 1: socket } = socketPair();
    const hint = url.searchParams.get("page");
    let access: Access;
    try {
      access = await this.#access(request, { hint, need: "capability" });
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
    const owns = access.actor.principal === this.#owner;
    this.ctx.acceptWebSocket(socket);
    socket.serializeAttachment({ until: Date.now() + TABLE_LEASE_MS } satisfies Attachment);
    const since = store.since(Number(url.searchParams.get("since") ?? Number.NaN));
    send(socket, {
      t: "hello",
      seq: store.seq,
      can_write: access.canWrite,
      can_share: owns,
      // Of a Page they can't open, anyone else is told nothing.
      placed: !hint || (owns ? store.isOn(hint) : access.pages.has(hint)),
      resumed: !!since,
    });
    if (since) send(socket, { t: "missed", seq: store.seq, change: since });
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

const send = (socket: WorkerSocket, frame: TableFrame) => socket.send(JSON.stringify(frame));
