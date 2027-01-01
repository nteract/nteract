// Who may reach a live table (table-host.ts), over scripted Page hosts that all
// belong to "ada", and what its sockets are sent. table-safety.test.mjs runs the
// real hosts. The gateway's side is table-tools.ts.
import assert from "node:assert/strict";
import { test } from "node:test";
import { TABLE_LEASE_MS } from "../shared/table-frames.ts";
import { sockets, tableStorage, tableWorld } from "./table-fixture.mjs";
import worker from "./index.ts";
import { LiveTable } from "./table-host.ts";
import { fingerprint } from "./mutations.ts";
import { newTableId, placeInsertedTables, tableTool } from "./table-tools.ts";

const page = (n) => `${String(n).repeat(8)}-1111-4111-8111-111111111111`;
const [A, B, C] = [page(1), page(2), page(3)];
const PROJ = "prj_11111111-2222-4333-8444-555555555555";
const CONTENT = "cccccccc-2222-4222-8222-333333333333";
const signal = new AbortController().signal;

/** Pages, each naming who may read or write it, and the tables they reach. */
function world(t, pages) {
  const tables = new Map();
  const asked = [];
  const catalogFaults = new Map();
  const env = {
    PAGES: {
      getByName: (id) => ({
        fetch: async (request) => {
          if (
            request.method === "POST" &&
            new URL(request.url).pathname === "/internal/content-target"
          )
            return Response.json({ ok: true });
          const who = request.headers.get("authorization");
          asked.push(id);
          const held = await pages[id];
          if (held instanceof Response) return held;
          if (held === "down") return Response.json({ error: "Later" }, { status: 503 });
          if (!who) return Response.json({ error: "Sign in", code: "auth" }, { status: 401 });
          const may = held?.[who];
          if (!may) return Response.json({ error: "Not found" }, { status: 404 });
          if (new URL(request.url).pathname === "/internal/tool")
            return Response.json({ page_id: id, table_ids: [...tables.keys()] });
          return Response.json({
            page_id: id,
            title: `Page ${id[0]}`,
            can_write: may === "write",
            shows: true,
            owner: "ada",
            project_id: null,
            project_content: false,
            actor: { principal: who, name: who, agent: null },
          });
        },
      }),
    },
    PROJECTS: {
      getByName: () => ({
        fetch: async (request) => {
          const path = new URL(request.url).pathname;
          if (path === "/internal/space/read") return Response.json({ ok: true });
          if (path === "/internal/space/content")
            return Response.json({ owner: "ada", page_id: CONTENT });
          return Response.json({ error: "not found" }, { status: 404 });
        },
      }),
    },
    CATALOGS: {
      getByName: () => ({
        fetch: async (request) => {
          const path = new URL(request.url).pathname;
          const fault = catalogFaults.get(path);
          if (fault) {
            catalogFaults.delete(path);
            return Response.json({ error: "Down" }, { status: 503 });
          }
          if (path === "/internal/location") {
            const body = await request.json();
            return Response.json({
              ok: true,
              complete: true,
              space_id: pages[body.page_id]?.project ?? null,
            });
          }
          return Response.json({ ok: true, complete: true, space_id: null });
        },
      }),
    },
    TABLES: {
      getByName: (id) => {
        let host = tables.get(id);
        if (!host) {
          const sockets = [];
          host = new LiveTable(
            {
              id: { name: id },
              storage: tableStorage(t),
              acceptWebSocket: (socket) => sockets.push(socket),
              getWebSockets: () => sockets.filter(({ closed }) => !closed),
            },
            env,
          );
          host.env = env;
          host.identify = async (request) => {
            const principal = request.headers.get("authorization");
            if (!principal) throw Object.assign(Error("Sign in"), { status: 401 });
            return { principal, canWrite: true, credentialKind: "oidc" };
          };
          tables.set(id, host);
        }
        return host;
      },
    },
  };
  const post = (who) =>
    new Request("https://pages.test/api/tool", {
      method: "POST",
      headers: who ? { authorization: who } : {},
    });
  let nonce = 0;
  const tool = async (who, operation, args) => {
    const input = operation === "edit_table" ? { nonce: `n${++nonce}`, ...args } : args;
    try {
      const answer = await tableTool(
        post(who),
        env,
        operation,
        input,
        who,
        signal,
        async () => 250,
      );
      return { status: answer.status, ...(await answer.json()) };
    } catch (error) {
      return { status: error.status, code: error.code };
    }
  };
  const make = async (who, on, extra) =>
    (
      await tool(who, "edit_table", {
        page_id: on,
        title: "T",
        columns: [{ column_id: "name" }],
        upsert_rows: [{ row_id: "a", cells: { name: "A" } }],
        ...extra,
      })
    ).table_id;
  const insert = (who, on, id, options) =>
    placeInsertedTables(
      post(who),
      env,
      on,
      [{ op: "insert_node", type: "dataframe", attrs: { binding: { source_id: id } } }],
      signal,
      options,
    );
  return { env, tables, asked, tool, make, insert, post, catalogFaults };
}

test("a table's people are its Page's people", async (t) => {
  const w = world(t, { [A]: { ada: "write", rob: "read" }, [B]: { eve: "write" } });
  const table_id = await w.make("ada", A);
  assert.match(table_id, /^tbl_[0-9a-f]{32}$/);
  const write = { table_id, upsert_rows: [{ row_id: "b" }] };
  assert.equal((await w.tool("ada", "edit_table", write)).status, 200);
  assert.equal((await w.tool("rob", "read_table", { table_id })).rows.length, 2);
  assert.equal((await w.tool("rob", "edit_table", write)).code, "table_read_only");
  // Someone on neither is told what a stranger to a missing table is told.
  const missing = { table_id: `tbl_${"0".repeat(32)}` };
  assert.deepEqual(
    [await w.tool("eve", "read_table", { table_id }), await w.tool("eve", "edit_table", write)],
    [
      await w.tool("eve", "read_table", missing),
      await w.tool("eve", "edit_table", { ...write, ...missing }),
    ],
  );
  // Naming a Page the table isn't on gives nothing.
  assert.equal(
    (await w.tool("eve", "read_table", { table_id, page_id: B })).code,
    "table_not_found",
  );
  assert.equal((await w.tool("", "read_table", { table_id })).status, 401);
});

test("making a table takes edit access to the Page", async (t) => {
  const w = world(t, { [A]: { rob: "read" } });
  for (const who of ["rob", "eve"]) {
    const refused = await w.tool(who, "edit_table", { page_id: A, title: "T", columns: [] });
    assert.equal(refused.code, "table_read_only", who);
  }
  assert.ok([...w.tables.values()].every(({ store }) => !store.exists()));
});

test("showing a table on a Page takes edit access to both", async (t) => {
  const w = world(t, {
    [A]: { ada: "write", bob: "write", rob: "read" },
    [B]: { ada: "read", bob: "write", rob: "write", eve: "read" },
  });
  const table_id = await w.make("ada", A);
  const here = { table_id, page_id: B };
  assert.equal((await w.insert("rob", B, table_id)).status, 403, "he only reads the table");
  assert.equal((await w.insert("ada", B, table_id)).status, 403, "she only reads the Page");
  assert.equal(await w.insert("bob", B, table_id, { check: true }), undefined);
  assert.equal(
    (await w.tool("eve", "read_table", here)).code,
    "table_not_found",
    "a check shows nothing",
  );
  assert.equal(await w.insert("bob", B, table_id), undefined);
  assert.equal((await w.tool("eve", "read_table", here)).status, 200);
  assert.equal(
    (await w.tool("rob", "edit_table", { ...here, title: "x" })).code,
    "table_read_only",
  );
});

test("a request asks the table's home and the Page it names, and no other", async (t) => {
  const everyone = { ada: "write", rob: "read" };
  const w = world(t, { [A]: { ada: "write" }, [B]: everyone, [C]: everyone });
  const table_id = await w.make("ada", A);
  for (const id of [B, C]) assert.equal(await w.insert("ada", id, table_id), undefined);
  w.asked.length = 0;
  const read = await w.tool("rob", "read_table", { table_id, page_id: B });
  assert.deepEqual([read.rows.length, read.can_write], [1, false]);
  assert.deepEqual(w.asked.sort(), [A, B]);
  w.asked.length = 0;
  assert.equal((await w.tool("rob", "read_table", { table_id })).code, "table_not_found");
  assert.ok(w.asked.every((id) => id === A));
});

test("a Page that can't answer matters only when the other doesn't settle it", async (t) => {
  const pages = { [A]: { ada: "write" }, [B]: { ada: "write", eve: "read" } };
  const w = world(t, pages);
  const table_id = await w.make("ada", A);
  await w.insert("ada", B, table_id);
  const eve = { table_id, page_id: B };
  pages[A] = "down";
  assert.equal((await w.tool("eve", "read_table", eve)).status, 200);
  assert.equal(
    (await w.tool("eve", "edit_table", { ...eve, title: "x" })).code,
    "table_unavailable",
    "she may be an editor of the Page that is down",
  );
  assert.equal((await w.tool("zed", "read_table", { table_id })).code, "table_unavailable");
  pages[A] = Response.json({ code: "auth", error: "Sign in" }, { status: 401 });
  assert.equal((await w.tool("eve", "read_table", eve)).status, 401, "a 401 is never ignored");
  pages[A] = { ada: "write" };
  pages[B] = "down";
  assert.equal((await w.tool("ada", "edit_table", { ...eve, title: "x" })).status, 200);
});

test("a create sent again finds the first table, and an id can't be aimed at", async (t) => {
  const w = world(t, { [A]: { ada: "write", bob: "write" } });
  const first = await w.make("ada", A, { nonce: "same" });
  assert.equal(await w.make("ada", A, { nonce: "same" }), first);
  assert.equal(w.tables.get(first).store.seq, 1);
  assert.equal(
    (await w.tool("ada", "edit_table", { page_id: A, nonce: "same", title: "U", columns: [] }))
      .code,
    "nonce_conflict",
  );
  assert.notEqual(await w.make("bob", A, { nonce: "same" }), first);
  assert.notEqual(await newTableId("ada", "same"), await newTableId("bob", "same"));
});

test("a Page lists its tables, and history names who and can be undone", async (t) => {
  const w = world(t, { [A]: { ada: "write" } });
  const table_id = await w.make("ada", A);
  const listed = await w.tool("ada", "read_table", { page_id: A });
  assert.deepEqual(
    listed.tables.map(({ title, row_count }) => [title, row_count]),
    [["T", 1]],
  );
  const { seq } = await w.tool("ada", "edit_table", { table_id, delete_rows: ["a"] });
  const undo = { table_id, undo: seq, nonce: "undo-once" };
  const undone = await w.tool("ada", "edit_table", undo);
  assert.deepEqual(await w.tool("ada", "edit_table", undo), undone);
  assert.deepEqual([undone.kept, undone.rows.inserted], [0, 1]);
  const { history } = await w.tool("ada", "read_table", { table_id, history: 5 });
  assert.deepEqual(
    history.map((entry) => [entry.seq, entry.actor.name, entry.undoes]),
    [
      [3, "ada", 2],
      [2, "ada", null],
      [1, "ada", null],
    ],
  );
  for (const bad of [{ undo: seq, title: "x" }, { undo: "2" }])
    assert.equal((await w.tool("ada", "edit_table", { table_id, ...bad })).code, "invalid_table");
});

test("an idempotent replay of a create whose receipt predates page_id replays for the home Page only", async (t) => {
  const w = world(t, { [A]: { ada: "write" }, [B]: { ada: "write" } });
  const body = {
    nonce: "legacy-nonce",
    title: "T",
    columns: [{ column_id: "name" }],
    upsert_rows: [{ row_id: "a", cells: { name: "A" } }],
  };
  const table_id = await w.make("ada", A, { ...body });
  assert.ok(table_id.startsWith("tbl_"));
  const host = w.tables.get(table_id);
  const legacyDigest = await fingerprint(
    "/internal/table/create",
    { title: body.title, columns: body.columns, upsert_rows: body.upsert_rows },
    { principal: "ada" },
  );
  const updated = host.ctx.storage.sql
    .exec("UPDATE receipts SET digest = ? RETURNING digest", legacyDigest)
    .toArray();
  assert.deepEqual(
    updated.map((row) => row.digest),
    [legacyDigest],
  );
  const again = await w.tool("ada", "edit_table", { page_id: A, ...body });
  assert.equal(again.status, 200);
  assert.equal(again.table_id, table_id);
  const elsewhere = await w.tool("ada", "edit_table", { page_id: B, ...body });
  assert.equal(elsewhere.status, 409);
  assert.equal(elsewhere.code, "nonce_conflict");
});

test("a retried create naming another Page is refused while the first one is unfinished", async (t) => {
  const w = world(t, { [A]: { ada: "write" }, [B]: { ada: "write" } });
  const body = {
    nonce: "stuck-nonce",
    title: "T",
    columns: [{ column_id: "name" }],
    upsert_rows: [{ row_id: "a", cells: { name: "A" } }],
  };
  w.catalogFaults.set("/internal/table-slot", "503");
  const stuck = await w.tool("ada", "edit_table", { page_id: A, ...body });
  assert.equal(stuck.status, 503);
  const cross = await w.tool("ada", "edit_table", { page_id: B, ...body });
  assert.equal(cross.status, 409);
  assert.equal(cross.code, "nonce_conflict");
  const same = await w.tool("ada", "edit_table", { page_id: A, ...body });
  assert.equal(same.status, 200);
});

test("an interrupted create on a project's child Page retries the child, and nothing else", async (t) => {
  const w = world(t, {
    [A]: { ada: "write", project: PROJ },
    [B]: { ada: "write", project: PROJ },
    [CONTENT]: { ada: "write" },
  });
  const body = { nonce: "child-create", title: "T", columns: [{ column_id: "name" }] };
  const create = (target) => w.tool("ada", "edit_table", { ...target, ...body });
  w.catalogFaults.set("/internal/table-slot", "503");
  assert.equal((await create({ page_id: A })).status, 503);
  const [[tableId, host]] = w.tables;
  const life = host.store.life();
  assert.equal(life.name, "creating");
  assert.equal(life.page_id, CONTENT);
  const redirected = await create({ project_id: PROJ });
  assert.equal(redirected.status, 409);
  assert.equal(redirected.code, "nonce_conflict");
  const resumed = await create({ page_id: A });
  assert.equal(resumed.status, 200);
  assert.equal(resumed.table_id, tableId);
  for (const target of [{ page_id: CONTENT }, { page_id: B }, { project_id: PROJ }]) {
    const refused = await create(target);
    assert.equal(refused.status, 409);
    assert.equal(refused.code, "nonce_conflict");
  }
  const again = await create({ page_id: A });
  assert.equal(again.status, 200);
  assert.equal(again.table_id, tableId);
});

test("a create replay on another Page gets a conflict, not a placement", async (t) => {
  const w = world(t, { [A]: { ada: "write" }, [B]: { ada: "write" } });
  const body = {
    nonce: "fixed-nonce",
    title: "T",
    columns: [{ column_id: "name" }],
    upsert_rows: [{ row_id: "a", cells: { name: "A" } }],
  };
  const first = await w.tool("ada", "edit_table", { page_id: A, ...body });
  assert.equal(first.status, 200);
  const same = await w.tool("ada", "edit_table", { page_id: A, ...body });
  assert.equal(same.status, 200);
  assert.equal(same.table_id, first.table_id, "a retry of the same create replays its receipt");
  const replay = await w.tool("ada", "edit_table", { page_id: B, ...body });
  assert.equal(replay.status, 409);
  assert.equal(replay.code, "nonce_conflict");
  assert.equal(w.tables.get(first.table_id).store.isOn(B), false);
});

test("a tab gets the table and each change, and nothing once its lease is over", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1_000 });
  const w = await tableWorld(t);
  const A = await w.page("A");
  const B = await w.page("B");
  await w.role(A, "viewer", w.member);
  const table_id = await w.makeOk("owner", A);
  const opened = sockets(t);
  const open = (who, query = "") => w.watch(opened, who, table_id, query);
  const kinds = ({ sent }) => sent.map((frame) => frame.t);
  const rob = await open("member", `?page=${A}`);
  assert.deepEqual(kinds(rob), ["hello", "table", "rows", "ready"]);
  assert.deepEqual(
    [rob.sent[0].can_write, rob.sent[0].owner, rob.sent[0].can_open, rob.sent[0].placed],
    [false, false, true, true],
  );
  const unplaced = await open("owner", `?page=${B}`);
  assert.deepEqual(
    [unplaced.sent[0].placed, unplaced.sent[0].owner],
    [false, true],
    "a pasted node says the Page doesn't show it",
  );
  await w.edit("owner", table_id, { title: "Two" });
  assert.deepEqual(rob.sent.at(-1), { t: "change", seq: 2, change: { title: "Two" } });
  assert.deepEqual(kinds(await open("member", "?since=1")), ["hello", "missed", "ready"]);
  assert.deepEqual(kinds(await open("member", "?since=99")), ["hello", "table", "rows", "ready"]);

  t.mock.timers.tick(TABLE_LEASE_MS);
  const before = rob.sent.length;
  await w.edit("owner", table_id, { title: "Three" });
  assert.equal(rob.sent.length, before, "nothing after the lease");
  assert.equal(rob.closed, 4408);

  const eve = await open("stranger");
  assert.deepEqual([kinds(eve), eve.sent[0].status, eve.closed], [["refused"], 404, 4403]);
  const nobody = await worker.fetch(
    new Request(`https://pages.invalid/api/tables/${table_id}/live`, {
      headers: { upgrade: "websocket" },
    }),
    w.env,
  );
  assert.equal(nobody.status, 401);
  const xorigin = await worker.fetch(
    new Request(`https://pages.invalid/api/tables/${table_id}/live`, {
      headers: { upgrade: "websocket", origin: "https://example.com" },
    }),
    w.env,
  );
  assert.equal(xorigin.status, 403);
  const agent = await worker.fetch(
    new Request(`https://pages.invalid/api/tables/${table_id}/live`, {
      headers: { upgrade: "websocket", authorization: "Bearer pages_test_token" },
    }),
    w.env,
  );
  assert.equal(agent.status, 403);
});
