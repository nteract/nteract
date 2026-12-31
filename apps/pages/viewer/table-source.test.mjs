// Live tables as named sources (table-source.ts), and the columns readers get.
import assert from "node:assert/strict";
import { test } from "node:test";
import { JSDOM } from "jsdom";
import { tableFromIPC } from "apache-arrow";
import { BehaviorSubject, NEVER } from "rxjs";
import { TestScheduler } from "rxjs/testing";
import { checkColumnSet } from "@nteract/output-frame/column-set";
import { snapshotColumns } from "../shared/table-columns.ts";
import { PageSourceStore } from "./page-source-store.ts";
import { Store } from "./store.ts";
import { columnsToIpc } from "./table-arrow.ts";
import { tableBar } from "./table-bar.ts";
import { TABLE_MISSING, liveTableSources } from "./table-source.ts";

const ID = `tbl_${"a".repeat(32)}`;
const columns = [
  { id: "n", name: "Name", type: "text", position: "a" },
  { id: "s", name: "Score", type: "number", position: "b" },
  { id: "d", name: "Done", type: "checkbox", position: "c" },
  { id: "w", name: "When", type: "date", position: "d" },
];
const table = (seq, ...rows) => ({
  title: "Runs",
  seq,
  columns,
  rows: rows.map((cells, at) => ({ id: `r${at}`, position: `a${at}`, cells })),
});
const ready = (value) => ({ status: "ready", table: value });

test("a table's columns pass the frame's own check and keep their blanks", () => {
  const set = snapshotColumns(table(1, { n: "a", s: 1.5, d: true, w: "2026-01-02" }, {}));
  checkColumnSet(set);
  assert.deepEqual(
    set.columns.map(({ name, type, nulls }) => [name, type, nulls && [...nulls]]),
    [
      ["row_id", "string", undefined],
      ["Name", "string", [1, 0]],
      ["Score", "number", [1, 0]],
      ["Done", "boolean", [1, 0]],
      ["When", "date", [1, 0]],
    ],
  );
  const arrow = tableFromIPC(columnsToIpc(set, ["row_id"]));
  assert.deepEqual(
    arrow.schema.fields.map(({ name, type }) => `${name}: ${type}`),
    ["Name: Utf8", "Score: Float64", "Done: Bool", "When: Date32<DAY>"],
  );
  assert.deepEqual(Object.values(arrow.get(1).toJSON()), [null, null, null, null]);
  assert.deepEqual(
    [arrow.get(0).Name, arrow.get(0).Score, arrow.get(0).Done, Number(arrow.get(0).When)],
    ["a", 1.5, true, Date.parse("2026-01-02")],
  );
  // A time makes it a column of times, and text keeps every byte.
  const timed = snapshotColumns(table(1, { n: "héllo 🙂", w: "2026-01-02T03:04" }, { n: "b" }));
  const row = tableFromIPC(columnsToIpc(timed)).get(0);
  assert.deepEqual([row.Name, Number(row.When)], ["héllo 🙂", Date.parse("2026-01-02T03:04Z")]);
  assert.equal(snapshotColumns(table(2)).numRows, 0);
});

test("a burst of edits is a few versions, and the last one always arrives", () => {
  const scheduler = new TestScheduler((actual, expected) => assert.deepEqual(actual, expected));
  scheduler.run(({ cold, expectObservable }) => {
    const table$ = cold("p-a-b-c 1000ms d", {
      p: { status: "pending" },
      a: ready(table(1, { s: 1 })),
      b: ready(table(2, { s: 2 })),
      c: ready(table(3, { s: 3 })),
      d: { status: "missing" },
    });
    const source = liveTableSources({ hold: () => ({ table$ }) }, { scheduler });
    let seen;
    source.versions(ID).subscribe((version) => {
      if (version) seen = source.columns(ID).columns[2].values[0];
    });
    expectObservable(source.versions(ID)).toBe("--a 499ms c 504ms d", {
      a: version(1),
      c: version(3),
      d: null,
    });
    scheduler.schedule(() => assert.equal(seen, 3), 600);
  });
  function version(seq) {
    return {
      source_id: ID,
      name: "Runs",
      asset_id: `${ID}@${seq}`,
      media_type: "application/vnd.apache.parquet",
      revision: String(seq),
      set_at: "",
      pins: {},
    };
  }
});

test("a store gives a table's versions beside the Page's sources, and none it can't read", () => {
  const table$ = new BehaviorSubject(ready(table(4, { s: 1 })));
  const store = new PageSourceStore({
    pageId: "p",
    doc$: NEVER,
    tables: liveTableSources({ hold: () => ({ table$ }) }),
  });
  const seen = [];
  const reading = store.versions([ID, "other"]).subscribe((versions) => seen.push(versions));
  assert.equal(seen.at(-1)[ID].revision, "4");
  assert.equal(seen.at(-1).other, null);
  const version = store.resolve({ source_id: ID });
  assert.equal(version.asset_id, `${ID}@4`);
  assert.equal(store.columnsOf(version).numRows, 1);
  assert.equal(store.columnsOf({ source_id: "other" }), undefined);
  reading.unsubscribe();
  store.destroy();
  assert.throws(() => store.resolve({ source_id: ID }), { reason: "closed" });
});

test("a table with no version says whether it was deleted", () => {
  for (const [status, said] of [
    ["unavailable", TABLE_MISSING],
    ["deleted", "This table was permanently deleted."],
  ]) {
    const tables = liveTableSources({ hold: () => ({ table$: new BehaviorSubject({ status }) }) });
    const seen = [];
    tables.versions(ID).subscribe((version) => seen.push(version));
    assert.deepEqual([seen, tables.missing(ID)], [[null], said]);
  }
});

test("a table's frame links to the table for whoever can open it, and offers to share one that isn't", async (t) => {
  const { window } = new JSDOM("");
  globalThis.document = window.document;
  t.after(() => {
    delete globalThis.document;
    window.close();
  });
  const access$ = new Store({ canWrite: false, owner: false, canOpen: false, placed: true });
  const asked = [];
  let answer = () => Promise.reject(Error("You can't edit this Page."));
  const tables = {
    hold: () => ({ access$ }),
    place: (id) => (asked.push(id), answer()),
  };
  const bar = tableBar({ tables, tableId: ID });
  bar.connect();
  assert.deepEqual([bar.link.hidden, bar.note.hidden], [true, true]);
  access$.update((now) => ({ ...now, canOpen: true, placed: false }));
  assert.deepEqual([bar.link.hidden, bar.note.hidden], [false, true], "a reader isn't asked");
  assert.equal(bar.link.getAttribute("href"), `/t/${ID}`);
  access$.update((now) => ({ ...now, canWrite: true }));
  assert.equal(bar.note.hidden, false);
  const share = bar.note.querySelector("button");
  const click = async () => {
    share.click();
    assert.equal(share.disabled, true);
    await new Promise((done) => setImmediate(done));
  };
  await click();
  assert.match(bar.note.textContent, /You can't edit this Page/);
  answer = () => Promise.resolve();
  await click();
  assert.deepEqual([asked, share.disabled], [[ID, ID], false]);
  answer = () =>
    Promise.reject(Object.assign(Error("Another Project's."), { code: "table_outside_project" }));
  await click();
  assert.equal(share.hidden, true, "where the table can't be shown, it isn't offered again");
  bar.disconnect();
  access$.update((now) => ({ ...now, placed: true }));
  assert.equal(bar.note.hidden, false, "a frame off the Page follows nothing");
});
