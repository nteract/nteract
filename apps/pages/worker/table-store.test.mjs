// One live table in SQLite (table-store.ts): it holds what a tab that applies
// each change holds, an undo takes back only what is still there, and history
// is trimmed instead of filling up.
import assert from "node:assert/strict";
import { test } from "node:test";
import { applyChange } from "../shared/table-changes.ts";
import { TABLE_LIMITS, queryTable } from "../shared/tables.ts";
import { sqliteObject } from "../test/sqlite-object.mjs";
import { ROW_BUDGET } from "./table-row-budget.ts";
import { LOG_LIMITS, TableStore } from "./table-store.ts";

const PAGE = "11111111-1111-4111-8111-111111111111";
const actor = { principal: "user:a", name: "Ada", agent: null };
const columns = [
  { column_id: "name", name: "Name", type: "text" },
  { column_id: "score", name: "Score", type: "number" },
  { column_id: "notes", name: "Notes", type: "markdown" },
];
let nonces = 0;
const by = (extra) => ({ actor, at: 1_000, ...extra });
function made(t, rows = [], storage = sqliteObject(t)) {
  const store = new TableStore(storage);
  store.prepare();
  store.step({ type: "create", claim: "c", owner: actor.principal, page_id: PAGE });
  let first;
  store.step({ type: "held" }, () => {
    first = store.open(
      { page_id: PAGE },
      { title: "Evals", columns, upsert_rows: rows },
      by({ receipt: { key: `k${++nonces}`, digest: "d" } }),
    );
  });
  return { store, storage, first };
}
const snapshot = (store) => ({
  title: store.title,
  seq: store.seq,
  columns: store.columns(),
  rows: [...store.rows()],
});
const cells = (store) => Object.fromEntries([...store.rows()].map(({ id, cells }) => [id, cells]));
const order = (store) => [...store.rows()].map(({ id }) => id);

test("an object with no table holds none, and reading it creates nothing", (t) => {
  const storage = sqliteObject(t);
  assert.equal(new TableStore(storage).exists(), false);
  assert.deepEqual(storage.rows("SELECT name FROM sqlite_master"), []);
  const { store } = made(t, [], storage);
  assert.equal(store.exists(), true);
  assert.equal(new TableStore(storage).seq, 1);
});

test("a refused edit leaves nothing behind", (t) => {
  const { store } = made(t, [{ row_id: "a", cells: { name: "A" } }]);
  const before = snapshot(store);
  assert.throws(
    () =>
      store.commit(
        {
          upsert_rows: [{ row_id: "b", cells: { name: "B" } }],
          patch_rows: [{ row_id: "gone", cells: { name: "x" } }],
        },
        by(),
      ),
    { code: "row_not_found" },
  );
  assert.deepEqual(snapshot(store), before);
  assert.equal(store.history().length, 1);
});

test("a retry gets the first answer, and the nonce refuses anything else", (t) => {
  const { store } = made(t);
  const receipt = { key: "user\0n", digest: "one" };
  const answer = store.commit({ upsert_rows: [{ row_id: "a" }] }, by({ receipt }));
  const { forward: _forward, ...kept } = answer;
  assert.deepEqual(store.receipt(receipt), kept);
  assert.throws(() => store.receipt({ ...receipt, digest: "two" }), { code: "nonce_conflict" });
  assert.equal(store.receipt({ key: "other", digest: "one" }), undefined);
});

/** Deterministic random edits, so a failure can be run again. */
function random(seed) {
  let state = seed;
  const next = () => {
    state = (state * 1_664_525 + 1_013_904_223) >>> 0;
    return state / 2 ** 32;
  };
  const upTo = (n) => Math.floor(next() * n);
  return { next, upTo, pick: (list) => list[upTo(list.length)] };
}
function randomEdit({ next, upTo, pick }, store) {
  const ids = order(store);
  const held = store.columns();
  const value = ({ type }) =>
    next() < 0.2 ? null : type === "number" ? upTo(9) : `${pick(["x", "é", "🦊", "2"])}${upTo(9)}`;
  const row = (row_id) => ({
    row_id,
    cells: Object.fromEntries(
      held.filter(() => next() < 0.6).map((column) => [column.id, value(column)]),
    ),
    ...(next() < 0.3 && { after_row_id: ids.length && next() < 0.8 ? pick(ids) : null }),
  });
  if (held.length > 1 && next() < 0.1)
    return { columns: [{ column_id: held.at(-1).id, after_column_id: null }] };
  const kind = upTo(10);
  if (kind < 4)
    return {
      upsert_rows: [...new Set(Array.from({ length: 1 + upTo(4) }, () => `r${upTo(30)}`))]
        .map(row)
        .filter(({ row_id, after_row_id }) => row_id !== after_row_id),
    };
  if (kind < 6 && ids.length) return { delete_rows: [pick(ids), pick(ids)] };
  if (kind === 6) return { title: `T${upTo(5)}` };
  if (kind === 7 && held.length > 1) return { delete_columns: [pick(held).id] };
  if (kind === 8)
    return {
      columns: [
        {
          column_id: `c${upTo(4)}`,
          name: `N${upTo(9)}`,
          ...(next() < 0.5 && { after_column_id: null }),
        },
      ],
    };
  return { columns: [{ column_id: pick(held).id, type: "text" }] };
}

test("a tab that applies each change holds what is stored, and undo goes all the way back", (t) => {
  for (let seed = 1; seed <= 40; seed++) {
    const dice = random(seed);
    const { store, storage } = made(t, [{ row_id: "r1", cells: { name: "One", score: 1 } }]);
    const states = [snapshot(store)];
    let tab = states[0];
    for (let step = 0; step < 25; step++) {
      const edit = randomEdit(dice, store);
      const { forward, seq } = store.commit(edit, by());
      if (!forward) continue;
      tab = applyChange(tab, seq, forward);
      states.push(snapshot(store));
      assert.deepEqual(tab, states.at(-1), `seed ${seed}, step ${step}: ${JSON.stringify(edit)}`);
    }
    // A tab away since any edit catches up to the same table, and is sent no
    // value the table doesn't hold now.
    const now = new Set(tab.rows.flatMap(({ cells }) => Object.values(cells)));
    for (const late of states) {
      const change = store.since(late.seq);
      assert.deepEqual(applyChange(late, tab.seq, change), tab, `seed ${seed} from ${late.seq}`);
      for (const row of Object.values(change.rows ?? {}))
        for (const value of Object.values(row?.c ?? {}))
          assert.ok(value === null || now.has(value), `seed ${seed} from ${late.seq}: ${value}`);
      if (change.title !== undefined) assert.equal(change.title, tab.title);
    }
    // Nobody else has edited, so undoing each in turn visits each state again.
    const visible = ({ title, columns: held, rows }) => ({
      title,
      columns: held.map(({ id, name, type }) => [id, name, type]),
      rows: rows.map(({ id, cells: values }) => [id, values]),
    });
    for (let at = states.length - 1; at > 0; at--) {
      const [{ change }] = storage.rows(
        "SELECT group_concat(data, '') AS change FROM (SELECT data FROM log_parts WHERE seq = ? ORDER BY part)",
        states[at].seq,
      );
      const { kept } = store.undo(states[at].seq, by());
      assert.equal(kept, 0, `seed ${seed}, undo ${at}: ${change}`);
      assert.deepEqual(
        visible(snapshot(store)),
        visible(states[at - 1]),
        `seed ${seed}, undo ${at}`,
      );
    }
  }
});

test("an undo leaves what someone has changed since", (t) => {
  const { store } = made(t, [
    { row_id: "a", cells: { name: "A", score: 1 } },
    { row_id: "b", cells: { name: "B", score: 2 } },
  ]);
  const bulk = store.commit(
    {
      upsert_rows: [
        { row_id: "a", cells: { score: 10 } },
        { row_id: "b", cells: { score: 20 } },
        { row_id: "c", cells: { name: "C" } },
        { row_id: "d", cells: { name: "D" } },
      ],
    },
    by(),
  );
  store.commit(
    {
      patch_rows: [
        { row_id: "a", cells: { score: 11 } },
        { row_id: "c", cells: { notes: "Mine" } },
      ],
    },
    by(),
  );
  const undone = store.undo(bulk.seq, by());
  assert.equal(undone.kept, 2);
  assert.deepEqual(cells(store), {
    a: { name: "A", score: 11 },
    b: { name: "B", score: 2 },
    c: { name: "C", notes: "Mine" },
  });
  assert.equal(store.history()[0].undoes, bulk.seq);
  // The undo is an edit like any other, so it can be undone.
  store.undo(undone.seq, by());
  assert.deepEqual(cells(store).b, { name: "B", score: 20 });
  assert.deepEqual(cells(store).d, { name: "D" });
  assert.throws(() => store.undo(1, by()), { code: "table_change_not_found" });
  assert.throws(() => store.undo(999, by()), { code: "table_change_not_found" });
});

test("a retried undo gets the first answer, and leaves a value written since", (t) => {
  const { store } = made(t, [{ row_id: "a", cells: { name: "one" } }]);
  const set = (name) => store.commit({ patch_rows: [{ row_id: "a", cells: { name } }] }, by());
  const { seq } = set("two");
  const receipt = { key: "undo", digest: "d" };
  const first = store.undo(seq, by({ receipt }));
  set("two");
  const { forward: _forward, ...kept } = first;
  assert.deepEqual(store.receipt(receipt), kept);
  assert.equal(kept.kept, 0);
  assert.equal(cells(store).a.name, "two");
});

test("undoing a new row leaves one made again under its id", (t) => {
  const { store } = made(t, [{ row_id: "a" }]);
  const { seq } = store.commit({ upsert_rows: [{ row_id: "b" }] }, by());
  store.commit({ delete_rows: ["b"] }, by());
  store.commit({ upsert_rows: [{ row_id: "b", after_row_id: null }] }, by());
  assert.equal(store.undo(seq, by()).kept, 1);
  assert.deepEqual(order(store), ["b", "a"]);
});

test("undoing a deleted column brings back its cells and leaves new rows alone", (t) => {
  const rows = Array.from({ length: 2_500 }, (_, i) => ({ row_id: `r${i}`, cells: { score: i } }));
  const { store } = made(t, rows.slice(0, 2_000));
  store.commit({ upsert_rows: rows.slice(2_000) }, by());
  const gone = store.commit({ delete_columns: ["score"] }, by());
  store.commit({ upsert_rows: [{ row_id: "new", cells: { name: "New" } }] }, by());
  assert.deepEqual(store.undo(gone.seq, by()).kept, 0);
  assert.deepEqual(
    store.columns().map(({ id }) => id),
    ["name", "score", "notes"],
  );
  assert.deepEqual(cells(store).r2499, { score: 2499 });
  assert.deepEqual(cells(store).new, { name: "New" });
});

test("a query reads the same rows as one over the whole table", (t) => {
  const { store } = made(
    t,
    Array.from({ length: 200 }, (_, i) => ({
      row_id: `r${i}`,
      cells: { name: `Run ${i % 7}`, ...(i % 3 && { score: (i * 37) % 50 }) },
    })),
  );
  const whole = { ...snapshot(store), rowCount: 200 };
  for (const query of [
    {},
    { where: [{ column_id: "score", op: "gte", value: "25" }], sort: [{ column_id: "score" }] },
    { search: "run 3", limit: 5, offset: 5 },
    { row_ids: ["r9", "r3", "nope"] },
    { row_ids: ["r9", "r3"], where: [{ column_id: "score", op: "empty" }] },
    { row_ids: [] },
  ])
    assert.deepEqual(store.query(query), queryTable(whole, query), JSON.stringify(query));
  assert.throws(() => store.query({ row_ids: "r1" }), { code: "invalid_table" });
});

test("history names the rows of a small edit, and deleted ones only for an editor", (t) => {
  const { store } = made(t, [
    { row_id: "a", cells: { name: "Alpha", notes: "x".repeat(200) } },
    { row_id: "b", cells: { name: "Beta" } },
  ]);
  const named = (options) => {
    const [{ rows }] = store.history(1, options);
    return rows?.map(({ row_id, name, change }) => [row_id, name, change]);
  };
  store.commit({ patch_rows: [{ row_id: "a", cells: { score: 1 } }] }, by());
  assert.deepEqual(named(), [["a", "Alpha", "updated"]]);
  store.commit({ patch_rows: [{ row_id: "a", cells: { name: "Renamed" } }] }, by());
  assert.deepEqual(
    store.history(2).map(({ rows }) => rows[0].name),
    ["Renamed", "Renamed"],
    "a row goes by the name it has now",
  );
  store.commit({ upsert_rows: [{ row_id: "c", cells: { score: 2 } }] }, by());
  assert.deepEqual(named(), [["c", null, "inserted"]]);
  store.commit({ patch_rows: [{ row_id: "c", cells: { name: "é".repeat(200) } }] }, by());
  assert.equal([...named()[0][1]].length, 80);

  store.commit({ delete_rows: ["a"] }, by());
  assert.equal(named(), undefined);
  assert.deepEqual(named({ gone: true }), [["a", "Renamed", "deleted"]]);
  const older = (options) => store.history(50, options).find(({ seq }) => seq === 2).rows;
  assert.equal(older(), undefined, "nor by an edit from before it was deleted");
  assert.equal(older({ gone: true })[0].name, "Renamed");

  store.commit({ delete_columns: ["score"] }, by());
  assert.equal(named({ gone: true }), undefined, "a deleted column names no rows");
  store.commit(
    { upsert_rows: ["d", "e", "f", "g"].map((row_id) => ({ row_id, cells: { name: row_id } })) },
    by(),
  );
  assert.equal(named(), undefined, "more rows than history names");
});

test("history is trimmed, and the table goes on taking edits", (t) => {
  const { store, storage } = made(t, [{ row_id: "a", cells: { score: 0 } }]);
  const text = "é".repeat(TABLE_LIMITS.markdown);
  const many = Array.from({ length: 60 }, (_, i) => `m${i}`);
  for (let i = 0; i < 12; i++)
    store.commit(
      { upsert_rows: many.map((row_id) => ({ row_id, cells: { notes: `${i}${text.slice(2)}` } })) },
      by(),
    );
  const [{ bytes, entries }] = storage.rows(
    "SELECT sum(bytes) AS bytes, count(*) AS entries FROM log",
  );
  assert.ok(bytes <= LOG_LIMITS.bytes, `${bytes} bytes of history`);
  assert.ok(entries < 13 && entries > 1);
  const [{ parts }] = storage.rows(
    "SELECT count(*) AS parts FROM log_parts WHERE seq NOT IN (SELECT seq FROM log)",
  );
  assert.equal(parts, 0);
  assert.equal(store.since(1), undefined, "too old to catch up from");
  assert.equal(store.commit({ title: "Still open" }, by()).changed, true);
});

test("a change is stored whole when an emoji falls on a part's edge", (t) => {
  const { store } = made(t);
  const cell = "🦊".repeat(TABLE_LIMITS.markdown / 2);
  const rows = Array.from({ length: 40 }, (_, i) => ({
    row_id: `${"r".repeat(1 + (i % 2))}${i}`,
    cells: { notes: cell },
  }));
  const { seq } = store.commit({ upsert_rows: rows }, by());
  store.commit({ delete_rows: rows.map(({ row_id }) => row_id) }, by());
  store.undo(seq + 1, by());
  assert.ok(Object.values(cells(store)).every(({ notes }) => notes === cell));
});

test("a row and a table have a size they stop at, and can always shrink", (t) => {
  const { store } = made(t);
  const wide = Array.from({ length: 40 }, (_, i) => ({ column_id: `n${i}`, type: "markdown" }));
  store.commit({ columns: wide }, by());
  const full = "x".repeat(TABLE_LIMITS.markdown);
  assert.throws(
    () =>
      store.commit(
        {
          upsert_rows: [
            { row_id: "a", cells: Object.fromEntries(wide.map((c) => [c.column_id, full])) },
          ],
        },
        by(),
      ),
    { code: "invalid_cell", message: /a row takes at most/ },
  );
  const half = Object.fromEntries(wide.slice(0, 28).map((c) => [c.column_id, full]));
  let added = 0;
  assert.throws(
    () => {
      for (;;) store.commit({ upsert_rows: [{ row_id: `f${added++}`, cells: half }] }, by());
    },
    { code: "table_full" },
  );
  assert.ok(added > 10);
  assert.equal(store.commit({ delete_rows: ["f0"] }, by()).changed, true);
});

test("secrets.put does not write a preview secret after a table is wiped", async (t) => {
  const { store } = made(t);
  store.remove({ owner: "user:owner", key: "k1", digest: "d1" });
  await store.secrets.put("host/purge-preview-secret", new Uint8Array([1, 2, 3]));
  assert.equal(await store.secrets.get("host/purge-preview-secret"), undefined);
});

const numbered = (from, count, score) =>
  Array.from({ length: count }, (_, i) => ({
    row_id: `r${from + i}`,
    cells: { name: `Row ${from + i}`, score },
  }));
const refusal = (run) => {
  try {
    run();
  } catch (error) {
    return error;
  }
  assert.fail("the edit was taken");
};

test("a person can fill a table at once, then waits for the rows they wrote", (t) => {
  const { store, storage } = made(t);
  const at = 5_000_000;
  for (let from = 0; from < 10_000; from += 2_000)
    store.commit({ upsert_rows: numbered(from, 2_000, 1) }, by({ at }));
  assert.equal(store.rowCount, 10_000);
  const before = store.seq;
  const again = { upsert_rows: numbered(0, 2_000, 2) };
  const refused = refusal(() => store.commit(again, by({ at })));
  assert.deepEqual([refused.status, refused.code], [429, "table_rate_limited"]);
  assert.equal(refused.details.retry_after_ms, 12_000);
  assert.equal(store.seq, before, "a refused edit writes nothing");
  // Someone else has their own allowance, and an edit that changes nothing is free.
  const other = { ...actor, principal: "user:b" };
  assert.equal(store.commit(again, by({ at, actor: other })).changed, true);
  assert.equal(store.commit(again, by({ at })).changed, false);
  // A fresh object, as after an idle one is unloaded, still knows.
  const woken = new TableStore(storage);
  const next = { upsert_rows: numbered(0, 2_000, 3) };
  refusal(() => woken.commit(next, by({ at: at + 11_999 })));
  assert.equal(woken.commit(next, by({ at: at + 12_000 })).changed, true);
});

test("deleting a column is charged for every row, and its undo still goes through", (t) => {
  const { store } = made(t);
  let at = 5_000_000;
  for (let from = 0; from < 10_000; from += 2_000)
    store.commit({ upsert_rows: numbered(from, 2_000, 1) }, by({ at }));
  at += ROW_BUDGET.ms;
  const { seq } = store.commit({ delete_columns: ["score"] }, by({ at }));
  const one = { upsert_rows: [{ row_id: "r0", cells: { name: "Changed" } }] };
  assert.equal(refusal(() => store.commit(one, by({ at }))).code, "table_rate_limited");
  assert.equal(store.undo(seq, by({ at })).changed, true);
  assert.equal(cells(store).r9999.score, 1);
  // Undo has a limit too.
  const redo = refusal(() => store.undo(store.seq, by({ at })));
  assert.deepEqual([redo.code, redo.details.retry_after_ms], ["table_rate_limited", ROW_BUDGET.ms]);
});

test("an edit larger than the whole allowance waits for a full one", (t) => {
  const { store } = made(t);
  let at = 5_000_000;
  for (let from = 0; from < 9_000; from += 1_500)
    store.commit({ upsert_rows: numbered(from, 1_500, 1) }, by({ at }));
  const edit = {
    delete_columns: ["score"],
    delete_rows: numbered(0, 500).map(({ row_id }) => row_id),
    upsert_rows: numbered(9_000, 1_500).map(({ row_id }) => ({ row_id, cells: { name: "New" } })),
  };
  const refused = refusal(() => store.commit(edit, by({ at })));
  assert.equal(refused.details.retry_after_ms, 54_000);
  at += refused.details.retry_after_ms;
  assert.equal(store.commit(edit, by({ at })).changed, true);
});
