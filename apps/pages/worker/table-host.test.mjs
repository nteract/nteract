// Who may reach a live table (table-host.ts), over scripted Page hosts that all
// belong to "ada", and what its sockets are sent. table-safety.test.mjs runs the
// real hosts. The gateway's side is table-tools.ts.
import assert from "node:assert/strict";
import { test } from "node:test";
import { TABLE_LEASE_MS } from "../shared/table-frames.ts";
import { sockets, tableStorage } from "./table-fixture.mjs";
import { LiveTable } from "./table-host.ts";
import { newTableId, placeInsertedTables, tableRoute, tableTool } from "./table-tools.ts";

const page = (n) => `${String(n).repeat(8)}-1111-4111-8111-111111111111`;
const [A, B, C] = [page(1), page(2), page(3)];
const signal = new AbortController().signal;

/** Pages, each naming who may read or write it, and the tables they reach. */
function world(t, pages) {
  const tables = new Map();
  const asked = [];
  const env = {
    PAGES: {
      getByName: (id) => ({
        fetch: async (request) => {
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
            owner: "ada",
            project_id: null,
            project_content: false,
            actor: { principal: who, name: who, agent: null },
          });
        },
      }),
    },
    CATALOGS: { getByName: () => ({ fetch: async () => Response.json({ ok: true }) }) },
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
      [{ op: "insert_node", type: "live-table", attrs: { table_id: id } }],
      signal,
      options,
    );
  return { env, tables, asked, tool, make, insert, post };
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

test("placing shares the table, and takes its owner and edit access to the Page", async (t) => {
  const w = world(t, {
    [A]: { ada: "write", rob: "read" },
    [B]: { ada: "write", eve: "read", rob: "write" },
    [C]: { ada: "read" },
  });
  const table_id = await w.make("ada", A);
  // Rob isn't the owner, so can't hand it to the people of B.
  assert.equal((await w.insert("rob", B, table_id)).status, 403);
  assert.equal((await w.insert("ada", C, table_id)).status, 403);
  assert.equal((await w.tool("eve", "read_table", { table_id })).code, "table_not_found");
  assert.equal(await w.insert("ada", B, table_id, { check: true }), undefined);
  assert.equal(
    (await w.tool("eve", "read_table", { table_id })).code,
    "table_not_found",
    "a check shares nothing",
  );
  assert.equal(await w.insert("ada", B, table_id), undefined);
  assert.equal((await w.tool("eve", "read_table", { table_id })).status, 200);
  assert.equal(
    (await w.tool("rob", "edit_table", { table_id, title: "Rob's" })).status,
    200,
    "an editor of either Page edits the table",
  );
  const places = await w.tables.get(table_id).fetch(
    new Request("https://t/internal/table/places", {
      method: "POST",
      headers: { authorization: "eve" },
      body: "{}",
    }),
  );
  const { places: seen, hidden } = await places.json();
  assert.deepEqual([seen.map(({ page_id }) => page_id), hidden], [[B], 1], "A isn't named to Eve");
});

test("read_table needs only the readable hint, but a browser checks for write access", async (t) => {
  const w = world(t, { [A]: { ada: "write", rob: "write" }, [B]: { ada: "write", rob: "read" } });
  const table_id = await w.make("ada", A);
  await w.insert("ada", B, table_id);
  w.asked.length = 0;
  const read = await w.tool("rob", "read_table", { table_id, page_id: B });
  assert.equal(read.rows.length, 1);
  assert.deepEqual(w.asked, [B]);
  assert.notEqual(read.can_write, false);

  w.asked.length = 0;
  const browser = await w.tables.get(table_id).fetch(
    new Request("https://t/internal/table/read", {
      method: "POST",
      headers: { authorization: "rob" },
      body: JSON.stringify({ page_id: B }),
    }),
  );
  assert.equal((await browser.json()).can_write, true);
  assert.deepEqual(w.asked, [B, A]);
});

test("a read without a hint doesn't wait for a slow Page after another grants access", async (t) => {
  const pages = { [A]: { ada: "write" }, [B]: { ada: "write", rob: "read" } };
  const w = world(t, pages);
  const table_id = await w.make("ada", A);
  await w.insert("ada", B, table_id);
  const slow = Promise.withResolvers();
  pages[A] = slow.promise;
  w.asked.length = 0;
  const result = await w.tool("rob", "read_table", { table_id });
  slow.resolve("down");
  assert.equal(result.status, 200);
  assert.deepEqual(w.asked.sort(), [A, B]);
});

test("fallback asks in parallel, tolerates outages but never ignores a 401", async (t) => {
  const pages = {
    [A]: { ada: "write", rob: "read" },
    [B]: { ada: "write" },
    [C]: { ada: "write", rob: "write" },
  };
  const w = world(t, pages);
  const table_id = await w.make("ada", A);
  for (const id of [B, C]) assert.equal(await w.insert("ada", id, table_id), undefined);
  const edit = () => w.tool("rob", "edit_table", { table_id, page_id: A, title: "Updated" });
  const b = Promise.withResolvers();
  const c = Promise.withResolvers();
  pages[B] = b.promise;
  pages[C] = c.promise;
  w.asked.length = 0;
  const pending = edit();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(w.asked[0], A);
  assert.deepEqual(w.asked.slice(1).sort(), [B, C]);
  b.resolve(Response.json({}, { status: 429 }));
  c.resolve({ rob: "write" });
  assert.equal((await pending).status, 200);

  pages[B] = Response.json({ code: "auth", error: "Sign in" }, { status: 401 });
  const refused = await w.tool("rob", "edit_table", { table_id, page_id: A, title: "Refused" });
  assert.equal(refused.status, 401);
  assert.equal(w.tables.get(table_id).store.title, "Updated");
});

test("a Page that can't answer matters only when no other does", async (t) => {
  const pages = { [A]: { ada: "write" }, [B]: { ada: "write", eve: "read" } };
  const w = world(t, pages);
  const table_id = await w.make("ada", A);
  await w.insert("ada", B, table_id);
  pages[A] = "down";
  assert.equal((await w.tool("ada", "edit_table", { table_id, title: "x" })).status, 200);
  assert.equal((await w.tool("eve", "read_table", { table_id })).status, 200);
  assert.equal(
    (await w.tool("eve", "edit_table", { table_id, title: "x" })).code,
    "table_unavailable",
    "she may be an editor of the Page that is down",
  );
  assert.equal((await w.tool("zed", "read_table", { table_id })).code, "table_unavailable");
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

test("a tab gets the table and each change, and nothing once its lease is over", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1_000 });
  const w = world(t, { [A]: { ada: "write", rob: "read" }, [B]: { ada: "write" } });
  const table_id = await w.make("ada", A);
  const opened = sockets(t);
  const open = async (who, query = "") => {
    const path = `/api/tables/${table_id}/live`;
    const request = new Request(`https://pages.test${path}${query}`, {
      headers: { upgrade: "websocket", ...(who && { authorization: who }) },
    });
    await tableRoute(request, w.env, path, async () => 250);
    return opened.at(-1);
  };
  const kinds = ({ sent }) => sent.map((frame) => frame.t);
  const rob = await open("rob", `?page=${A}`);
  assert.deepEqual(kinds(rob), ["hello", "table", "rows", "ready"]);
  assert.deepEqual(
    [rob.sent[0].can_write, rob.sent[0].can_share, rob.sent[0].placed],
    [false, false, true],
  );
  const unplaced = await open("ada", `?page=${B}`);
  assert.deepEqual(
    [unplaced.sent[0].placed, unplaced.sent[0].can_share],
    [false, true],
    "a pasted node says it isn't shared there",
  );
  await w.tool("ada", "edit_table", { table_id, title: "Two" });
  assert.deepEqual(rob.sent.at(-1), { t: "change", seq: 2, change: { title: "Two" } });
  assert.deepEqual(kinds(await open("rob", "?since=1")), ["hello", "missed", "ready"]);
  assert.deepEqual(kinds(await open("rob", "?since=99")), ["hello", "table", "rows", "ready"]);

  t.mock.timers.tick(TABLE_LEASE_MS);
  const before = rob.sent.length;
  await w.tool("ada", "edit_table", { table_id, title: "Three" });
  assert.equal(rob.sent.length, before, "nothing after the lease");
  assert.equal(rob.closed, 4408);

  const eve = await open("eve");
  assert.deepEqual([kinds(eve), eve.sent[0].status, eve.closed], [["refused"], 404, 4403]);
  const nobody = await open(undefined);
  assert.equal(nobody.sent[0].status, 401);
});
