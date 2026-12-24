// Test support: real Catalog hosts and stubbed Page hosts over in-memory
// storage and SQLite D1, for listing tests that need many shared Pages
// without creating each one. The Worker never imports it.
import { CATALOG_LANE_HEADER } from "./catalog-lanes.ts";
import { placeCatalog } from "./catalog-recipients.ts";
import assert from "node:assert/strict";
import * as A from "@automerge/automerge";
import { createAuthFixture } from "../auth-fixtures.mjs";
import { sqliteD1 } from "../test/sqlite-d1.mjs";
import { sqliteObject } from "../test/sqlite-object.mjs";
import { Catalog, Page } from "./index.ts";
import { DocumentPolicy } from "./policy.ts";
import { plainStub } from "./plain-stub.mjs";
import { Storage } from "./projects-fixture.mjs";

export const namespace = "user:anaconda-fixture";
export const owner = `${namespace}:fixture-user`;
export const member = `${namespace}:member`;
export const id = (n) => `${String(n).padStart(8, "0")}-0000-4000-8000-000000000000`;
/** An ISO time `n` seconds into the fixture day. */
export const at = (n) => new Date(Date.UTC(2026, 9, 1, 0, 0, n)).toISOString();
export const viewerAcl = { revision: 1, members: { [member]: { role: "viewer", generation: 1 } } };

/** In-memory Catalog storage with real SQLite behind `sql` and
 * `transactionSync` (test/sqlite-object.mjs). `executed` counts every SQL
 * statement and transaction, so a test can prove none ran. */
export class SqlStorage extends Storage {
  executed = 0;
  constructor(t) {
    super();
    const sqlite = sqliteObject(t);
    const count = () => this.executed++;
    this.sqlite = sqlite;
    this.sql = {
      exec(query, ...bindings) {
        count();
        return sqlite.sql.exec(query, ...bindings);
      },
      get databaseSize() {
        return sqlite.sql.databaseSize;
      },
    };
  }
  transactionSync(fn) {
    this.executed++;
    return this.sqlite.transactionSync(fn);
  }
  /** Direct read for assertions; not counted. */
  rows(query, ...values) {
    return this.sqlite.rows(query, ...values);
  }
}

/** With `sql`, each Catalog's storage is a SqlStorage. `db` replaces the D1
 * binding. */
export async function catalogFixture(
  t,
  { index = "1", sql = false, db = sqliteD1(t).open() } = {},
) {
  const auth = await createAuthFixture();
  t.mock.method(globalThis, "fetch", auth.fetch);
  const pages = new Map();
  const catalogs = new Map();
  const jobs = [];
  const env = {
    ...auth.env,
    DB: db,
    ...(index && { PAGES_CATALOG_INDEX: index }),
    PAGES: {
      getByName: (pageId) =>
        pages.get(pageId) ?? {
          fetch: async () => Response.json({ error: "Page not found" }, { status: 404 }),
        },
    },
    CATALOGS: {
      getByName: (principal) => {
        if (!catalogs.has(principal))
          catalogs.set(
            principal,
            new Catalog(
              {
                id: { name: principal },
                storage: sql ? new SqlStorage(t) : new Storage(),
                waitUntil: (promise) => jobs.push(promise),
              },
              env,
            ),
          );
        return catalogs.get(principal);
      },
    },
  };
  const tokens = {
    [owner]: auth.apiKey(),
    [member]: auth.apiKey({ userId: "member" }),
  };
  const catalog = (principal) => env.CATALOGS.getByName(principal);
  /** One operation of `principal`'s own on its Catalog, in `lane`
   * (catalog-lanes.ts), or the queue without one. */
  const ask = (principal, operation, args = {}, lane) =>
    catalog(principal).fetch(
      new Request("https://pages.invalid/internal/catalog", {
        method: "POST",
        headers: {
          authorization: `Bearer ${tokens[principal]}`,
          ...(lane && { [CATALOG_LANE_HEADER]: lane }),
        },
        body: JSON.stringify({ operation, arguments: args }),
      }),
    );
  /** One list_pages call, whatever its status. */
  const listRaw = async (principal, args = {}) => {
    const response = await ask(principal, "list_pages", args);
    return {
      status: response.status,
      source: response.headers.get("x-pages-catalog-source"),
      body: await response.json(),
    };
  };
  const list = async (principal, args = {}) => {
    const { status, source, body } = await listRaw(principal, args);
    assert.equal(status, 200, JSON.stringify(body));
    return { source, body };
  };
  /** A real Page host with stubbed sync resources. */
  const addPage = (pageId, title, acl = { revision: 0, members: {} }) => {
    const storage = new Storage();
    const doc = A.from({ page_id: pageId, title });
    const page = Object.assign(Object.create(Page.prototype), {
      env,
      ready: Promise.resolve(),
      tail: Promise.resolve(),
      ctx: { storage, waitUntil: (promise) => jobs.push(promise) },
      metadata: { pageId, owner, deleted: false, documentId: "doc", acl },
      handle: { doc: () => doc, broadcast() {} },
      wires: new Set(),
      repo: { delete: async () => {} },
    });
    page.plain = plainStub(page.repo);
    page.policy = new DocumentPolicy({
      metadata: () => page.policyMetadata ?? page.metadata,
    });
    page.fetch = page.run.bind(page);
    pages.set(pageId, page);
    return page;
  };
  const settle = async () => {
    while (jobs.length) await Promise.allSettled(jobs.splice(0));
  };
  /** `principal` has used Pages, so hosts deliver to its Catalog
   * (catalog-recipients.ts). */
  const arrive = (principal) => placeCatalog(env, catalog(principal).ctx.storage, principal);
  /** List until the account's index serves, and return how many listings
   * that took. */
  const untilReady = async (principal) => {
    for (let listing = 0; listing < 400; listing++)
      if ((await list(principal, { limit: 1 })).source === "index") return listing;
    throw new Error("the account index never became ready");
  };
  /** Walk from the first page until next_cursor is null. `between(request)`
   * runs before each request. */
  const walk = async (principal, args, between) => {
    const seen = [];
    const sources = [];
    let cursor;
    for (let request = 0; request < 2000; request++) {
      if (between) await between(request);
      const { source, body } = await list(principal, { ...args, ...(cursor && { cursor }) });
      assert.ok(body.pages.length <= (args.limit ?? 100));
      seen.push(...body.pages.map((page) => page.page_id));
      sources.push(source);
      cursor = body.next_cursor;
      if (!cursor) return { seen, sources };
    }
    throw new Error("the walk did not end");
  };
  return {
    auth,
    db,
    env,
    pages,
    catalog,
    list,
    ask,
    listRaw,
    addPage,
    settle,
    arrive,
    untilReady,
    walk,
  };
}
