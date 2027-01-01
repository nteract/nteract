// Live tables beside the real gateway, Page, Project and Catalog hosts of
// projects-fixture.mjs. Node tests only.
import assert from "node:assert/strict";
import { sqliteObject } from "../test/sqlite-object.mjs";
import worker, { LiveTable } from "./index.ts";
import { world } from "./projects-fixture.mjs";

/** SQLite storage with the object's one alarm, which a test rings itself. */
export function tableStorage(t) {
  const storage = sqliteObject(t);
  storage.alarmAt = null;
  storage.setAlarm = async (at) => void (storage.alarmAt = Number(at));
  storage.deleteAlarm = async () => void (storage.alarmAt = null);
  return storage;
}

/** The runtime's socket pair: what the server sends is kept. */
export function sockets(t) {
  const { WebSocketPair, Response: Native } = globalThis;
  const opened = [];
  globalThis.WebSocketPair = class {
    constructor() {
      const socket = {
        sent: [],
        accept() {},
        send: (text) => socket.sent.push(JSON.parse(text)),
        close: (code) => (socket.closed = code),
        serializeAttachment: (value) => (socket.attachment = value),
        deserializeAttachment: () => socket.attachment,
      };
      opened.push(socket);
      this[0] = {};
      this[1] = socket;
    }
  };
  globalThis.Response = class extends Native {
    constructor(body, init) {
      super(body, init?.status === 101 ? { status: 200 } : init);
    }
  };
  t.after(() => Object.assign(globalThis, { WebSocketPair, Response: Native }));
  return opened;
}

/** `world` with a TABLES binding, and helpers for tables on its Pages. */
export async function tableWorld(t, options) {
  const w = await world(t, options);
  const objects = new Map();
  const open = (id) => {
    const held = objects.get(id) ?? { storage: tableStorage(t), sockets: [] };
    held.host = new LiveTable(
      {
        id: { name: id },
        storage: held.storage,
        waitUntil: (promise) => w.jobs.push(promise),
        acceptWebSocket: (socket) => held.sockets.push(socket),
        getWebSockets: () => held.sockets.filter(({ closed }) => !closed),
      },
      w.env,
    );
    objects.set(id, held);
    return held;
  };
  /** Requests to a table's object, by path, that a test makes fail. */
  const faults = new Map();
  w.env.TABLES = {
    getByName: (id) => ({
      fetch: async (request) => {
        const { pathname } = new URL(request.url);
        const fault = faults.get(pathname);
        if (fault === "before") return Response.json({ error: "Down" }, { status: 503 });
        const answer = await (objects.get(id) ?? open(id)).host.fetch(request);
        if (fault !== "lost") return answer;
        return Response.json({ error: "Lost" }, { status: 500 });
      },
    }),
  };
  /** A browser's request to /api/tables, with its session. */
  const api = async (who, path, body = {}) => {
    const response = await worker.fetch(
      new Request(`https://pages.invalid/api/tables${path}`, {
        method: "POST",
        headers: { ...(await w.credential(who, "", "", true)), "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
      w.env,
    );
    return { status: response.status, body: await response.json() };
  };
  /** The frames `who`'s tab gets, over the socket `opened` keeps. */
  const watch = async (opened, who, id, query = "") => {
    await worker.fetch(
      new Request(`https://pages.invalid/api/tables/${id}/live${query}`, {
        headers: { ...(await w.credential(who, "", "", true)), upgrade: "websocket" },
      }),
      w.env,
    );
    return opened.at(-1);
  };
  const page = async (title, who = "owner", args = {}) => {
    const made = await w.createPage({ title, ...args }, who);
    assert.equal(made.status, 200, JSON.stringify(made.body));
    return made.body.page_id;
  };
  const make = (who, pageId, args = {}) =>
    w.call(who, "edit_table", {
      page_id: pageId,
      nonce: w.key(),
      title: "Runs",
      columns: [{ column_id: "name", name: "Name" }],
      upsert_rows: [{ row_id: "a", cells: { name: "A" } }],
      ...args,
    });
  const makeOk = async (who, pageId, args) => {
    const made = await make(who, pageId, args);
    assert.equal(made.status, 200, JSON.stringify(made.body));
    return made.body.table_id;
  };
  const edit = (who, id, args) =>
    w.call(who, "edit_table", { table_id: id, nonce: w.key(), ...args });
  const read = (who, id, args = {}) => w.call(who, "read_table", { table_id: id, ...args });
  /** Show a table on a Page, as a person in the browser does with
   * `person`, or as their agent. */
  const insert = async (who, pageId, id, person = true) => {
    const { body } = await w.call(who, "read_page", { page_id: pageId });
    return w.call(
      who,
      "edit_page",
      {
        page_id: pageId,
        revision: body.revision,
        nonce: w.key(),
        operations: [
          { op: "insert_node", type: "dataframe", attrs: { binding: { source_id: id } } },
        ],
      },
      person,
    );
  };
  const role = async (pageId, value, principal = w.member) => {
    const { body } = await w.call("owner", "get_page_access", { page_id: pageId });
    const set = await w.call("owner", "manage_page_access", {
      page_id: pageId,
      action: "set_role",
      principal,
      role: value,
      expected_revision: body.access?.revision ?? body.revision ?? 0,
      nonce: w.key(),
    });
    assert.equal(set.status, 200, JSON.stringify(set.body));
  };
  const trash = async (pageId, who = "owner") => {
    const moved = await w.call(who, "delete_page", { page_id: pageId, nonce: w.key() });
    assert.equal(moved.status, 200, JSON.stringify(moved.body));
  };
  const purge = async (pageId, who = "owner") => {
    const preview = await w.call(who, "purge_page", { page_id: pageId, action: "preview" });
    assert.equal(preview.status, 200, JSON.stringify(preview.body));
    return w.call(who, "purge_page", {
      page_id: pageId,
      action: "confirm",
      preview_token: preview.body.preview_token,
      nonce: w.key(),
    });
  };
  return {
    ...w,
    objects,
    tableFaults: faults,
    reopen: open,
    api,
    watch,
    page,
    make,
    makeOk,
    edit,
    read,
    insert,
    role,
    trash,
    purge,
    /** Delete a table as `who` does after agreeing to its preview. */
    remove: async (who, id, { nonce = w.key(), between } = {}) => {
      const preview = await w.call(who, "delete_table", { table_id: id, action: "preview" });
      if (preview.status !== 200) return preview;
      await between?.();
      return w.call(who, "delete_table", {
        table_id: id,
        action: "confirm",
        preview_token: preview.body.preview_token,
        nonce,
      });
    },
    /** What `who` is told a purge of the Page does to its tables. */
    doomed: async (pageId, who = "owner") => {
      const { status, body } = await w.call(who, "purge_page", {
        page_id: pageId,
        action: "preview",
      });
      assert.equal(status, 200, JSON.stringify(body));
      return { token: body.preview_token, tables: body.live_tables };
    },
    confirm: (pageId, token, { who = "owner", nonce = w.key() } = {}) =>
      w.call(who, "purge_page", {
        page_id: pageId,
        action: "confirm",
        preview_token: token,
        nonce,
      }),
    /** Every value left in a table's storage, for a purge to have cleared. */
    stored: (id) => {
      const { storage } = objects.get(id);
      return Object.fromEntries(
        ["rows", "columns", "log", "log_parts", "receipts", "places"].map((name) => [
          name,
          storage.rows(`SELECT count(*) AS n FROM ${name}`)[0].n,
        ]),
      );
    },
    ring: async (id) => {
      objects.get(id).storage.alarmAt = null;
      await objects.get(id).host.alarm?.();
      await w.settle();
    },
    /** The Page object's alarm, as the runtime rings it. */
    ringPage: async (id) => {
      w.pages.get(id).ctx.storage.alarmAt = null;
      await w.pages.get(id).alarm();
    },
    slots: async (principal = w.owner) =>
      (await w.catalogStorage(principal).list({ prefix: "table/" })).size,
  };
}
