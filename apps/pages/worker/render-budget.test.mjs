import assert from "node:assert/strict";
import { test } from "node:test";
import { sqliteD1 } from "../test/sqlite-d1.mjs";
import { catalogIndexTimeouts } from "./catalog-index.ts";
import { isolateSetupTimeouts } from "./isolate-setup.ts";
import {
  MAX_RENDER_MS,
  migrateRenderBudget,
  renderBudgetDatabase,
  renderBudgetLimits,
  reserveRenders,
  settleRender,
} from "./render-budget.ts";

const HOLD = 30_000;
const NOW = Date.UTC(2026, 11, 6, 12, 0, 0);
const LIMITS = { budgetMs: 100 * HOLD, agentDaily: 50, cardDaily: 40 };

async function ledger(t) {
  const d1 = sqliteD1(t, "pages-render-");
  const db = d1.open();
  await migrateRenderBudget(db);
  return { db, open: d1.open };
}

let serial = 0;
/** One agent render of `page` in `theme`; fields override. */
const request = (fields = {}) => ({
  kind: "agent",
  account: "acct-1",
  pageId: "page-1",
  target: "page",
  renders: [{ id: `r${++serial}`, theme: "light" }],
  holdMs: HOLD,
  now: NOW,
  ...fields,
});
const both = (prefix = `c${++serial}`) => [
  { id: `${prefix}-light`, theme: "light" },
  { id: `${prefix}-dark`, theme: "dark" },
];

const charged = (db, month = "2026-12") =>
  db.rows("SELECT charged_ms FROM pages_render_budget WHERE month = ?", month)[0]?.charged_ms;
const counted = (db, day = "2026-12-06", kind = "agent", account = "acct-1") =>
  db.rows(
    "SELECT renders FROM pages_render_counts WHERE day = ? AND kind = ? AND account = ?",
    day,
    kind,
    account,
  )[0]?.renders;
const reservations = (db) =>
  db.rows("SELECT * FROM pages_render_reservations ORDER BY reserved_at, id");
const everything = (db) => ({
  budget: db.rows("SELECT * FROM pages_render_budget ORDER BY month"),
  counts: db.rows("SELECT * FROM pages_render_counts ORDER BY day, kind, account"),
  reservations: reservations(db),
});

const refused = (code, retryAt) => ({ reserved: false, code, retryAt });
const RESERVED = { reserved: true };

test("the migration creates the ledger, is idempotent, and survives two connections at once", async (t) => {
  const d1 = sqliteD1(t, "pages-render-");
  const [a, b] = [d1.open(), d1.open()];
  assert.deepEqual(await Promise.all([migrateRenderBudget(a), migrateRenderBudget(b)]), [1, 1]);
  assert.equal(await migrateRenderBudget(a), 1);
  const tables = a
    .rows("SELECT name FROM sqlite_master WHERE name LIKE 'pages_render%' ORDER BY name")
    .map((row) => row.name);
  assert.deepEqual(tables, [
    "pages_render_budget",
    "pages_render_counts",
    "pages_render_reservations",
    "pages_render_reservations_by_attempt",
    "pages_render_reservations_by_render",
    "pages_render_reservations_by_time",
    "pages_render_schema",
  ]);
  assert.equal(a.rows("SELECT count(*) AS n FROM pages_render_schema")[0].n, 1);
});

test("the database accessor needs the catalog index gate and brings the ledger current", async (t) => {
  const db = sqliteD1(t, "pages-render-").open();
  assert.equal(await renderBudgetDatabase({ DB: db }), null);
  assert.equal(await renderBudgetDatabase({ DB: db, PAGES_CATALOG_INDEX: "false" }), null);
  assert.equal(await renderBudgetDatabase({ PAGES_CATALOG_INDEX: "1" }), null);
  assert.equal(await renderBudgetDatabase({ DB: db, PAGES_CATALOG_INDEX: "1" }), db);
  assert.equal(db.rows("SELECT max(version) AS v FROM pages_render_schema")[0].v, 1);
  // No catalog table is created or needed.
  assert.deepEqual(db.rows("SELECT name FROM sqlite_master WHERE name LIKE 'pages_catalog%'"), []);
});

test("a reservation records its rows, charges the month and counts the day", async (t) => {
  const { db } = await ledger(t);
  const renders = both("card-1");
  assert.deepEqual(
    await reserveRenders(db, request({ kind: "card", account: "owner-1", renders }), LIMITS),
    RESERVED,
  );
  assert.equal(charged(db), 2 * HOLD);
  assert.equal(counted(db, "2026-12-06", "card", "owner-1"), 2);
  const rows = reservations(db);
  assert.deepEqual(
    rows.map(({ reserved_by, ...row }) => {
      assert.match(reserved_by, /^[0-9a-f-]{36}$/);
      return row;
    }),
    ["card-1-dark", "card-1-light"].map((id) => ({
      id,
      month: "2026-12",
      day: "2026-12-06",
      kind: "card",
      account: "owner-1",
      page_id: "page-1",
      target: "page",
      theme: id.endsWith("dark") ? "dark" : "light",
      reserved_at: NOW,
      held_ms: HOLD,
      spent_ms: null,
      settled_by: null,
    })),
  );
  assert.equal(rows[0].reserved_by, rows[1].reserved_by);
});

test("the budget refuses one render past its ceiling and names the next month", async (t) => {
  const { db } = await ledger(t);
  const limits = { ...LIMITS, budgetMs: 3 * HOLD };
  for (let page = 0; page < 3; page++)
    assert.deepEqual(await reserveRenders(db, request({ pageId: `p${page}` }), limits), RESERVED);
  assert.equal(charged(db), 3 * HOLD);
  const before = everything(db);
  assert.deepEqual(
    await reserveRenders(db, request({ pageId: "p3" }), limits),
    refused("render_budget_spent", Date.UTC(2027, 0, 1)),
  );
  assert.deepEqual(everything(db), before);
  // A shorter hold that fits exactly is served: equal to the ceiling passes.
  const roomy = { ...limits, budgetMs: 3 * HOLD + 1 };
  assert.deepEqual(await reserveRenders(db, request({ pageId: "p3", holdMs: 1 }), roomy), RESERVED);
  assert.equal(charged(db), 3 * HOLD + 1);
});

test("the daily count refuses one render past its limit and names the next day", async (t) => {
  const { db } = await ledger(t);
  const limits = { ...LIMITS, agentDaily: 2 };
  assert.deepEqual(await reserveRenders(db, request({ pageId: "a" }), limits), RESERVED);
  assert.deepEqual(await reserveRenders(db, request({ pageId: "b" }), limits), RESERVED);
  assert.equal(counted(db), 2);
  const before = everything(db);
  assert.deepEqual(
    await reserveRenders(db, request({ pageId: "c" }), limits),
    refused("render_daily_limit", Date.UTC(2026, 11, 7)),
  );
  assert.deepEqual(everything(db), before);
  // Another account, and the other kind, count apart.
  assert.deepEqual(
    await reserveRenders(db, request({ pageId: "c", account: "acct-2" }), limits),
    RESERVED,
  );
  assert.deepEqual(
    await reserveRenders(
      db,
      request({ pageId: "c", kind: "card", target: "card", renders: both() }),
      limits,
    ),
    RESERVED,
  );
  // Two renders at once need room for two.
  const cards = { ...LIMITS, cardDaily: 3 };
  assert.deepEqual(
    await reserveRenders(
      db,
      request({ pageId: "d", kind: "card", account: "o", renders: both() }),
      cards,
    ),
    RESERVED,
  );
  assert.deepEqual(
    await reserveRenders(
      db,
      request({ pageId: "e", kind: "card", account: "o", renders: both() }),
      cards,
    ),
    refused("render_daily_limit", Date.UTC(2026, 11, 7)),
  );
});

test("zero limits refuse every reservation", async (t) => {
  const { db } = await ledger(t);
  assert.deepEqual(
    await reserveRenders(db, request(), { ...LIMITS, budgetMs: 0 }),
    refused("render_budget_spent", Date.UTC(2027, 0, 1)),
  );
  assert.deepEqual(
    await reserveRenders(db, request(), { ...LIMITS, agentDaily: 0 }),
    refused("render_daily_limit", Date.UTC(2026, 11, 7)),
  );
  assert.deepEqual(
    await reserveRenders(db, request({ kind: "card", renders: both() }), {
      ...LIMITS,
      cardDaily: 0,
    }),
    refused("render_daily_limit", Date.UTC(2026, 11, 7)),
  );
  assert.deepEqual(everything(db), { budget: [], counts: [], reservations: [] });
});

test("a fixed order names the refusal when two or three limits refuse at once", async (t) => {
  const { db } = await ledger(t);
  const tight = { budgetMs: HOLD, agentDaily: 1, cardDaily: 1 };
  assert.deepEqual(await reserveRenders(db, request(), tight), RESERVED);
  const soon = NOW + 10_000;
  // All three: budget spent, daily count reached, and the same Page inside a minute.
  assert.deepEqual(
    await reserveRenders(db, request({ now: soon }), tight),
    refused("render_budget_spent", Date.UTC(2027, 0, 1)),
  );
  // Budget and daily count.
  assert.deepEqual(
    await reserveRenders(db, request({ pageId: "other", now: soon }), tight),
    refused("render_budget_spent", Date.UTC(2027, 0, 1)),
  );
  // Daily count and the gap.
  assert.deepEqual(
    await reserveRenders(db, request({ now: soon }), { ...tight, budgetMs: LIMITS.budgetMs }),
    refused("render_daily_limit", Date.UTC(2026, 11, 7)),
  );
  // Budget and the gap.
  assert.deepEqual(
    await reserveRenders(db, request({ now: soon }), { ...tight, agentDaily: 50 }),
    refused("render_budget_spent", Date.UTC(2027, 0, 1)),
  );
});

test("card pictures stop at four fifths of the budget, and agents spend the last fifth", async (t) => {
  const { db } = await ledger(t);
  const limits = { ...LIMITS, budgetMs: 10 * HOLD };
  // Four cards of two themes fill the card ceiling (8 holds of 10) exactly.
  for (let page = 0; page < 4; page++)
    assert.deepEqual(
      await reserveRenders(
        db,
        request({ kind: "card", pageId: `p${page}`, target: "card", renders: both() }),
        limits,
      ),
      RESERVED,
    );
  assert.equal(charged(db), 8 * HOLD);
  assert.deepEqual(
    await reserveRenders(
      db,
      request({ kind: "card", pageId: "p4", target: "card", renders: [both()[0]] }),
      limits,
    ),
    refused("render_budget_spent", Date.UTC(2027, 0, 1)),
  );
  assert.deepEqual(await reserveRenders(db, request({ pageId: "x" }), limits), RESERVED);
  assert.deepEqual(await reserveRenders(db, request({ pageId: "y" }), limits), RESERVED);
  assert.equal(charged(db), 10 * HOLD);
  assert.deepEqual(
    await reserveRenders(db, request({ pageId: "z" }), limits),
    refused("render_budget_spent", Date.UTC(2027, 0, 1)),
  );
  // The fifth is floored: a budget of 9 ms leaves cards 9 - floor(9 / 5) = 8 ms.
  const odd = { ...LIMITS, budgetMs: 9 };
  const january = Date.UTC(2027, 0, 15);
  assert.deepEqual(
    await reserveRenders(db, request({ kind: "card", pageId: "q", now: january, holdMs: 9 }), odd),
    refused("render_budget_spent", Date.UTC(2027, 1, 1)),
  );
  assert.deepEqual(
    await reserveRenders(db, request({ kind: "card", pageId: "q", now: january, holdMs: 8 }), odd),
    RESERVED,
  );
});

test("a card reserves both themes or neither: one theme too soon refuses both", async (t) => {
  const { db } = await ledger(t);
  const card = (fields) => request({ kind: "card", target: "card", ...fields });
  assert.deepEqual(
    await reserveRenders(db, card({ renders: [{ id: "dark-only", theme: "dark" }] }), LIMITS),
    RESERVED,
  );
  const before = everything(db);
  assert.deepEqual(
    await reserveRenders(db, card({ renders: both(), now: NOW + 30_000 }), LIMITS),
    refused("render_too_soon", NOW + 60_000),
  );
  assert.deepEqual(everything(db), before);
});

test("the one-minute gap holds per Page, target and theme, across a restarted host", async (t) => {
  const { db, open } = await ledger(t);
  assert.deepEqual(await reserveRenders(db, request(), LIMITS), RESERVED);
  assert.deepEqual(
    await reserveRenders(db, request({ now: NOW + 59_999 }), LIMITS),
    refused("render_too_soon", NOW + 60_000),
  );
  // Another theme, target or Page is served at once.
  assert.deepEqual(
    await reserveRenders(db, request({ renders: [{ id: "dark", theme: "dark" }] }), LIMITS),
    RESERVED,
  );
  assert.deepEqual(await reserveRenders(db, request({ target: "view:v1" }), LIMITS), RESERVED);
  assert.deepEqual(await reserveRenders(db, request({ pageId: "page-2" }), LIMITS), RESERVED);
  // A second connection (a restarted host) keeps the gap.
  const restarted = open();
  assert.deepEqual(
    await reserveRenders(restarted, request({ now: NOW + 30_000 }), LIMITS),
    refused("render_too_soon", NOW + 60_000),
  );
  // Exactly a minute later it is served, and the gap runs from the latest render.
  assert.deepEqual(
    await reserveRenders(restarted, request({ now: NOW + 60_000 }), LIMITS),
    RESERVED,
  );
  assert.deepEqual(
    await reserveRenders(db, request({ now: NOW + 61_000 }), LIMITS),
    refused("render_too_soon", NOW + 120_000),
  );
});

test("months and days roll over in UTC at the last millisecond of a month, a year and a leap February", async (t) => {
  for (const [last, keys, next, nextMonthStart] of [
    // [last ms, its month and day, the next ms's month and day, the next month's start]
    [
      Date.UTC(2026, 10, 30, 23, 59, 59, 999),
      ["2026-11", "2026-11-30"],
      ["2026-12", "2026-12-01"],
      Date.UTC(2026, 11, 1),
    ],
    [
      Date.UTC(2026, 11, 31, 23, 59, 59, 999),
      ["2026-12", "2026-12-31"],
      ["2027-01", "2027-01-01"],
      Date.UTC(2027, 0, 1),
    ],
    [
      Date.UTC(2027, 0, 31, 23, 59, 59, 999),
      ["2027-01", "2027-01-31"],
      ["2027-02", "2027-02-01"],
      Date.UTC(2027, 1, 1),
    ],
    [
      Date.UTC(2028, 1, 28, 23, 59, 59, 999),
      ["2028-02", "2028-02-28"],
      ["2028-02", "2028-02-29"],
      Date.UTC(2028, 2, 1),
    ],
    [
      Date.UTC(2028, 1, 29, 23, 59, 59, 999),
      ["2028-02", "2028-02-29"],
      ["2028-03", "2028-03-01"],
      Date.UTC(2028, 2, 1),
    ],
  ]) {
    const { db } = await ledger(t);
    const label = new Date(last).toISOString();
    const spent = { budgetMs: HOLD, agentDaily: 1, cardDaily: 1 };
    const roomy = { ...spent, budgetMs: 10 * HOLD };
    assert.deepEqual(
      await reserveRenders(db, request({ now: last, pageId: "a" }), spent),
      RESERVED,
    );
    assert.deepEqual(
      await reserveRenders(db, request({ now: last, pageId: "b" }), spent),
      refused("render_budget_spent", nextMonthStart),
      label,
    );
    assert.deepEqual(
      await reserveRenders(db, request({ now: last, pageId: "b" }), roomy),
      refused("render_daily_limit", last + 1),
      label,
    );
    assert.deepEqual(
      await reserveRenders(db, request({ now: last + 1, pageId: "b" }), roomy),
      RESERVED,
    );
    assert.deepEqual(
      reservations(db).map((row) => [row.month, row.day]),
      [keys, next],
      label,
    );
    assert.equal(counted(db, keys[1]), 1, label);
    assert.equal(counted(db, next[1]), 1, label);
    assert.equal(
      db.rows("SELECT sum(charged_ms) AS total FROM pages_render_budget")[0].total,
      2 * HOLD,
      label,
    );
  }
});

// The concurrency tests hold every batch until all are bound, then release
// them across two connections. node:sqlite runs each batch to completion, so
// these show that the guards hold whatever order the batches land in; they
// cannot show D1 interleaving statements. D1 runs a batch as one transaction,
// and that is the guarantee the ledger rests on.

/** Wrap `db.batch` so each call waits for `gate` after its statements are bound. */
function heldBatches(db, gate) {
  const batch = db.batch.bind(db);
  db.batch = async (statements) => {
    await gate;
    return batch(statements);
  };
}

test("concurrent reservations from two hosts never pass the budget", async (t) => {
  const { db, open } = await ledger(t);
  const other = open();
  let release;
  const gate = new Promise((resolve) => (release = resolve));
  heldBatches(db, gate);
  heldBatches(other, gate);
  const room = 5;
  const limits = { ...LIMITS, budgetMs: room * HOLD };
  const attempts = Array.from({ length: 24 }, (_, index) =>
    reserveRenders(index % 2 ? other : db, request({ pageId: `p${index}` }), limits),
  );
  release();
  const answers = await Promise.all(attempts);
  assert.equal(answers.filter((answer) => answer.reserved).length, room);
  assert.equal(answers.filter((answer) => answer.code === "render_budget_spent").length, 24 - room);
  assert.equal(charged(db), room * HOLD);
  assert.equal(counted(db), room);
  assert.equal(reservations(db).length, room);
});

test("concurrent reservations of one Page and theme serve one", async (t) => {
  const { db, open } = await ledger(t);
  const other = open();
  let release;
  const gate = new Promise((resolve) => (release = resolve));
  heldBatches(db, gate);
  heldBatches(other, gate);
  const attempts = Array.from({ length: 8 }, (_, index) =>
    reserveRenders(index % 2 ? other : db, request(), LIMITS),
  );
  release();
  const answers = await Promise.all(attempts);
  assert.equal(answers.filter((answer) => answer.reserved).length, 1);
  for (const answer of answers.filter((answer) => !answer.reserved))
    assert.deepEqual(answer, refused("render_too_soon", NOW + 60_000));
  assert.equal(charged(db), HOLD);
  assert.equal(counted(db), 1);
});

test("a replay with the same ids is reserved and counts nothing twice, before and after a settle", async (t) => {
  const { db, open } = await ledger(t);
  const ask = request({ kind: "card", target: "card", renders: both("replayed") });
  // The first answer is lost after the commit.
  let deliver;
  db.holdAnswer = new Promise((resolve) => (deliver = resolve));
  const lost = reserveRenders(db, ask, LIMITS);
  await new Promise((resolve) => setImmediate(resolve));
  const restarted = open();
  assert.deepEqual(await reserveRenders(restarted, { ...ask, now: NOW + 1_000 }, LIMITS), RESERVED);
  deliver();
  assert.deepEqual(await lost, RESERVED);
  assert.equal(charged(db), 2 * HOLD);
  assert.equal(counted(db, "2026-12-06", "card"), 2);
  assert.deepEqual(await settleRender(db, { id: "replayed-light", spentMs: 1_000 }), {
    settled: true,
  });
  const settled = everything(db);
  // Even with every limit spent, the replay is still reserved and changes nothing.
  assert.deepEqual(
    await reserveRenders(db, ask, { budgetMs: 0, agentDaily: 0, cardDaily: 0 }),
    RESERVED,
  );
  assert.deepEqual(everything(db), settled);
  // Past the one-minute gap, with room left, the replay is still only a replay.
  assert.deepEqual(await reserveRenders(db, { ...ask, now: NOW + 10 * 60_000 }, LIMITS), RESERVED);
  assert.deepEqual(everything(db), settled);
});

test("ids recorded in part throw", async (t) => {
  const { db } = await ledger(t);
  assert.deepEqual(
    await reserveRenders(db, request({ renders: [{ id: "a", theme: "light" }] }), LIMITS),
    RESERVED,
  );
  await assert.rejects(
    reserveRenders(
      db,
      request({
        now: NOW + 120_000,
        renders: [
          { id: "a", theme: "light" },
          { id: "b", theme: "dark" },
        ],
      }),
      LIMITS,
    ),
    /another render or in part/,
  );
  assert.equal(reservations(db).length, 1);
});

test("an id reused for another render throws, even where limits would refuse", async (t) => {
  const { db } = await ledger(t);
  const original = request({ renders: [{ id: "used", theme: "light" }] });
  assert.deepEqual(await reserveRenders(db, original, LIMITS), RESERVED);
  const spentEverywhere = { budgetMs: 0, agentDaily: 0, cardDaily: 0 };
  const before = everything(db);
  for (const fields of [
    { pageId: "page-2" },
    { target: "view:v1" },
    { kind: "card" },
    { account: "acct-2" },
    { renders: [{ id: "used", theme: "dark" }] },
    { holdMs: HOLD + 1 },
  ]) {
    await assert.rejects(
      reserveRenders(db, { ...original, ...fields }, spentEverywhere),
      /another render or in part/,
      JSON.stringify(fields),
    );
    assert.deepEqual(everything(db), before, JSON.stringify(fields));
  }
  // The original itself is still a replay.
  assert.deepEqual(await reserveRenders(db, original, spentEverywhere), RESERVED);
});

test("ids from two separate reservations asked together throw", async (t) => {
  const { db } = await ledger(t);
  const card = (renders, now) => request({ kind: "card", target: "card", renders, now });
  assert.deepEqual(
    await reserveRenders(db, card([{ id: "l", theme: "light" }], NOW), LIMITS),
    RESERVED,
  );
  assert.deepEqual(
    await reserveRenders(db, card([{ id: "d", theme: "dark" }], NOW + 1), LIMITS),
    RESERVED,
  );
  const before = everything(db);
  await assert.rejects(
    reserveRenders(
      db,
      card(
        [
          { id: "l", theme: "light" },
          { id: "d", theme: "dark" },
        ],
        NOW + 2,
      ),
      { budgetMs: 0, agentDaily: 0, cardDaily: 0 },
    ),
    /another render or in part/,
  );
  assert.deepEqual(everything(db), before);
  // One render of a two-render reservation is not a replay of it either.
  assert.deepEqual(await reserveRenders(db, card(both("pair"), NOW + 120_000), LIMITS), RESERVED);
  await assert.rejects(
    reserveRenders(db, card([both("pair")[0]], NOW + 120_000), LIMITS),
    /another render or in part/,
  );
  assert.equal(reservations(db).length, 4);
  assert.deepEqual(everything(db).budget, [{ month: "2026-12", charged_ms: 4 * HOLD }]);
});

test("a clock behind a stored reservation is refused until a minute after the stored time", async (t) => {
  const { db, open } = await ledger(t);
  assert.deepEqual(await reserveRenders(db, request({ now: NOW }), LIMITS), RESERVED);
  const behind = open();
  assert.deepEqual(
    await reserveRenders(behind, request({ now: NOW - 30_000 }), LIMITS),
    refused("render_too_soon", NOW + 60_000),
  );
});

test("a settle returns the unused hold once, in the reservation's own month", async (t) => {
  const { db } = await ledger(t);
  const lateNovember = Date.UTC(2026, 10, 30, 23, 59, 50);
  await reserveRenders(
    db,
    request({ now: lateNovember, renders: [{ id: "nov", theme: "light" }] }),
    LIMITS,
  );
  const earlyDecember = Date.UTC(2026, 11, 1, 0, 0, 10);
  await reserveRenders(
    db,
    request({ now: earlyDecember, pageId: "page-2", renders: [{ id: "dec", theme: "light" }] }),
    LIMITS,
  );
  assert.equal(charged(db, "2026-11"), HOLD);
  assert.equal(charged(db), HOLD);
  // Settled in December, the November reservation moves November.
  assert.deepEqual(await settleRender(db, { id: "nov", spentMs: 4_000 }), { settled: true });
  assert.equal(charged(db, "2026-11"), 4_000);
  assert.equal(charged(db), HOLD);
  const row = reservations(db).find((r) => r.id === "nov");
  assert.equal(row.spent_ms, 4_000);
  assert.match(row.settled_by, /^[0-9a-f-]{36}$/);
  // A second settle changes nothing.
  const before = everything(db);
  assert.deepEqual(await settleRender(db, { id: "nov", spentMs: 1 }), { settled: false });
  assert.deepEqual(everything(db), before);
  // An unknown id changes nothing.
  assert.deepEqual(await settleRender(db, { id: "nobody", spentMs: 1 }), { settled: false });
  assert.deepEqual(everything(db), before);
  // The December hold, never settled, stays charged in full.
  assert.equal(charged(db), HOLD);
});

test("a settle above the hold charges the month up, and spentMs is clamped", async (t) => {
  const { db } = await ledger(t);
  for (const [id, page] of [
    ["over", "a"],
    ["max", "b"],
    ["neg", "c"],
    ["frac", "d"],
  ])
    await reserveRenders(db, request({ pageId: page, renders: [{ id, theme: "light" }] }), LIMITS);
  assert.equal(charged(db), 4 * HOLD);
  await settleRender(db, { id: "over", spentMs: 45_000 });
  assert.equal(charged(db), 4 * HOLD + 15_000);
  await settleRender(db, { id: "max", spentMs: 10 * MAX_RENDER_MS });
  assert.equal(charged(db), 4 * HOLD + 15_000 + (MAX_RENDER_MS - HOLD));
  await settleRender(db, { id: "neg", spentMs: -5 });
  assert.equal(charged(db), 3 * HOLD + 15_000 + (MAX_RENDER_MS - HOLD));
  await settleRender(db, { id: "frac", spentMs: 1_000.6 });
  assert.equal(charged(db), 2 * HOLD + 15_000 + (MAX_RENDER_MS - HOLD) + 1_001);
  assert.deepEqual(Object.fromEntries(reservations(db).map((row) => [row.id, row.spent_ms])), {
    over: 45_000,
    max: MAX_RENDER_MS,
    neg: 0,
    frac: 1_001,
  });
});

test("a failed statement anywhere in the reserve batch rolls the whole batch back", async (t) => {
  const { db } = await ledger(t);
  // Old rows the prune would delete, so a rolled-back prune shows too.
  await reserveRenders(db, request({ now: NOW - 10 * 86_400_000, pageId: "old" }), LIMITS);
  const before = everything(db);
  for (let position = 0; position < 6; position++) {
    db.failAt = position;
    await assert.rejects(
      reserveRenders(db, request({ pageId: `p${position}` }), LIMITS),
      /injected database failure/,
    );
    assert.deepEqual(everything(db), before, `failure at ${position}`);
  }
});

test("a failed statement anywhere in the settle batch rolls the whole batch back", async (t) => {
  const { db } = await ledger(t);
  await reserveRenders(db, request({ renders: [{ id: "s", theme: "light" }] }), LIMITS);
  const before = everything(db);
  for (let position = 0; position < 2; position++) {
    db.failAt = position;
    await assert.rejects(settleRender(db, { id: "s", spentMs: 1 }), /injected database failure/);
    assert.deepEqual(everything(db), before, `failure at ${position}`);
  }
  assert.deepEqual(await settleRender(db, { id: "s", spentMs: 1 }), { settled: true });
});

test("a reservation prunes rows past a day and counts past a week, and keeps months", async (t) => {
  const { db } = await ledger(t);
  const at = (ms) => NOW - ms;
  const DAY = 86_400_000;
  await reserveRenders(
    db,
    request({ now: at(8 * DAY), renders: [{ id: "week-old", theme: "light" }] }),
    LIMITS,
  );
  await reserveRenders(
    db,
    request({ now: at(7 * DAY), pageId: "b", renders: [{ id: "seven", theme: "light" }] }),
    LIMITS,
  );
  await reserveRenders(
    db,
    request({ now: at(DAY + 1), pageId: "c", renders: [{ id: "day-old", theme: "light" }] }),
    LIMITS,
  );
  await reserveRenders(
    db,
    request({ now: at(DAY), pageId: "d", renders: [{ id: "a-day", theme: "light" }] }),
    LIMITS,
  );
  await reserveRenders(
    db,
    request({ pageId: "e", renders: [{ id: "now", theme: "light" }] }),
    LIMITS,
  );
  assert.deepEqual(
    reservations(db).map((row) => row.id),
    ["a-day", "now"],
  );
  assert.deepEqual(
    db.rows("SELECT day FROM pages_render_counts ORDER BY day").map((row) => row.day),
    ["2026-11-29", "2026-12-05", "2026-12-06"],
  );
  assert.equal(charged(db, "2026-11"), 2 * HOLD);
  // A settle of a pruned id changes nothing.
  const before = everything(db);
  assert.deepEqual(await settleRender(db, { id: "day-old", spentMs: 1 }), { settled: false });
  assert.deepEqual(everything(db), before);
});

test("only a reserving call prunes: a refusal and a replay leave old rows in place", async (t) => {
  const { db } = await ledger(t);
  const DAY = 86_400_000;
  const old = request({ now: NOW - 10 * DAY, renders: [{ id: "old", theme: "light" }] });
  assert.deepEqual(await reserveRenders(db, old, LIMITS), RESERVED);
  const before = everything(db);
  // A refusal ten days later prunes nothing.
  assert.deepEqual(
    await reserveRenders(db, request({ pageId: "p" }), { ...LIMITS, agentDaily: 0 }),
    refused("render_daily_limit", Date.UTC(2026, 11, 7)),
  );
  assert.deepEqual(everything(db), before);
  // A replay ten days later answers for the row and does not delete it.
  assert.deepEqual(await reserveRenders(db, { ...old, now: NOW }, LIMITS), RESERVED);
  assert.deepEqual(everything(db), before);
  // A reserving call prunes both the reservation and the count.
  assert.deepEqual(await reserveRenders(db, request({ pageId: "p" }), LIMITS), RESERVED);
  assert.deepEqual(
    reservations(db).map((row) => [row.page_id, row.reserved_at]),
    [["p", NOW]],
  );
  assert.deepEqual(
    db.rows("SELECT day FROM pages_render_counts").map((row) => row.day),
    ["2026-12-06"],
  );
});

test("the limits parse: defaults, values and zero, and a malformed limit fails closed at zero", () => {
  const defaults = { budgetMs: 600 * 60_000, agentDaily: 50, cardDaily: 40 };
  assert.deepEqual(renderBudgetLimits(undefined), defaults);
  assert.deepEqual(renderBudgetLimits({}), defaults);
  assert.deepEqual(
    renderBudgetLimits({
      PAGES_RENDER_BUDGET_MINUTES: "",
      PAGES_RENDER_DAILY_LIMIT: "",
      PAGES_RENDER_CARD_DAILY_LIMIT: "",
    }),
    defaults,
  );
  assert.deepEqual(
    renderBudgetLimits({
      PAGES_RENDER_BUDGET_MINUTES: "   ",
      PAGES_RENDER_DAILY_LIMIT: null,
      PAGES_RENDER_CARD_DAILY_LIMIT: "\t",
    }),
    defaults,
  );
  assert.deepEqual(
    renderBudgetLimits({
      PAGES_RENDER_BUDGET_MINUTES: "120",
      PAGES_RENDER_DAILY_LIMIT: " 7 ",
      PAGES_RENDER_CARD_DAILY_LIMIT: 3,
    }),
    { budgetMs: 120 * 60_000, agentDaily: 7, cardDaily: 3 },
  );
  assert.deepEqual(
    renderBudgetLimits({
      PAGES_RENDER_BUDGET_MINUTES: "0",
      PAGES_RENDER_DAILY_LIMIT: "0",
      PAGES_RENDER_CARD_DAILY_LIMIT: "0",
    }),
    { budgetMs: 0, agentDaily: 0, cardDaily: 0 },
  );
  assert.equal(
    renderBudgetLimits({ PAGES_RENDER_BUDGET_MINUTES: "999999" }).budgetMs,
    999_999 * 60_000,
  );
  const malformed = ["-1", "1.5", "1e3", "ten", "1000000", "0x10", "12 3"];
  // A value that is not a string or a whole number in range is malformed too,
  // whatever its text would read as.
  const wrongType = [
    true,
    7.5,
    -1,
    1_000_000,
    Number.NaN,
    [],
    [120],
    ["  "],
    {},
    Object.create(null),
  ];
  for (const [index, bad] of [...malformed, ...wrongType].entries())
    assert.deepEqual(
      renderBudgetLimits({
        PAGES_RENDER_BUDGET_MINUTES: bad,
        PAGES_RENDER_DAILY_LIMIT: bad,
        PAGES_RENDER_CARD_DAILY_LIMIT: bad,
      }),
      { budgetMs: 0, agentDaily: 0, cardDaily: 0 },
      `malformed limit ${index}`,
    );
  // One malformed limit leaves the others alone.
  assert.deepEqual(renderBudgetLimits({ PAGES_RENDER_DAILY_LIMIT: "5O" }), {
    ...defaults,
    agentDaily: 0,
  });
});

test("bad input throws a TypeError and writes nothing", async (t) => {
  const { db } = await ledger(t);
  const long = "x".repeat(513);
  for (const fields of [
    { kind: "robot" },
    { account: "" },
    { account: long },
    { pageId: "" },
    { pageId: 7 },
    { target: long },
    { renders: [] },
    { renders: "light" },
    { renders: [{ id: "", theme: "light" }] },
    { renders: [{ id: long, theme: "light" }] },
    { renders: [{ id: "a", theme: "sepia" }] },
    {
      renders: [
        { id: "a", theme: "light" },
        { id: "a", theme: "dark" },
      ],
    },
    {
      renders: [
        { id: "a", theme: "light" },
        { id: "b", theme: "light" },
      ],
    },
    { holdMs: 0 },
    { holdMs: MAX_RENDER_MS + 1 },
    { holdMs: 1.5 },
    { holdMs: "30000" },
    { now: Number.NaN },
    { now: Number.POSITIVE_INFINITY },
    { now: -1 },
    { now: Date.UTC(10000, 0, 1) },
  ])
    await assert.rejects(
      reserveRenders(db, request(fields), LIMITS),
      TypeError,
      JSON.stringify(fields),
    );
  for (const input of [
    { id: "", spentMs: 1 },
    { id: long, spentMs: 1 },
    { id: "a", spentMs: Number.NaN },
    { id: "a", spentMs: Number.POSITIVE_INFINITY },
    { id: "a", spentMs: "1" },
  ])
    await assert.rejects(settleRender(db, input), TypeError, JSON.stringify(input));
  assert.deepEqual(everything(db), { budget: [], counts: [], reservations: [] });
});

test("limits that are not non-negative integers throw a TypeError, and the last ms of 9999 is a time", async (t) => {
  const { db } = await ledger(t);
  for (const bad of [
    { ...LIMITS, budgetMs: -1 },
    { ...LIMITS, agentDaily: 1.5 },
    { ...LIMITS, cardDaily: Number.NaN },
    { ...LIMITS, budgetMs: "100" },
    { agentDaily: 1, cardDaily: 1 },
    null,
  ])
    await assert.rejects(reserveRenders(db, request(), bad), TypeError, JSON.stringify(bad));
  assert.deepEqual(everything(db), { budget: [], counts: [], reservations: [] });
  const last = Date.UTC(9999, 11, 31, 23, 59, 59, 999);
  assert.deepEqual(await reserveRenders(db, request({ now: last }), LIMITS), RESERVED);
  assert.deepEqual(
    reservations(db).map((row) => [row.month, row.day]),
    [["9999-12", "9999-12-31"]],
  );
});

/** Shorten the D1 and setup timeouts for one test. */
function shortTimeouts(t, attempt = 150) {
  const saved = { ...catalogIndexTimeouts };
  const savedSetup = { ...isolateSetupTimeouts };
  Object.assign(catalogIndexTimeouts, { read: 40, write: 40 });
  Object.assign(isolateSetupTimeouts, { attempt });
  t.after(() => {
    Object.assign(catalogIndexTimeouts, saved);
    Object.assign(isolateSetupTimeouts, savedSetup);
  });
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test("a hung D1 times the accessor out, and a call passes once D1 answers again", async (t) => {
  shortTimeouts(t);
  const db = sqliteD1(t, "pages-render-").open();
  const env = { DB: db, PAGES_CATALOG_INDEX: "1" };
  const startedAt = Date.now();
  db.mode = "hang";
  await assert.rejects(renderBudgetDatabase(env), /Render budget timed out/);
  assert.deepEqual(db.rows("SELECT name FROM sqlite_master WHERE name LIKE 'pages_render%'"), []);
  // The hung setup is held until its own deadline; past it, a call sets the
  // schema up against a D1 that answers.
  db.mode = "ok";
  await sleep(startedAt + isolateSetupTimeouts.attempt + 50 - Date.now());
  // The schema setup that follows is real work; a loaded machine gets room.
  Object.assign(catalogIndexTimeouts, { read: 5_000, write: 5_000 });
  assert.equal(await renderBudgetDatabase(env), db);
  assert.equal(db.rows("SELECT max(version) AS v FROM pages_render_schema")[0].v, 1);
});

test("a hung or failing D1 rejects a reserve and a settle", async (t) => {
  shortTimeouts(t);
  const { db } = await ledger(t);
  await reserveRenders(db, request({ renders: [{ id: "s", theme: "light" }] }), LIMITS);
  const before = everything(db);
  db.mode = "hang";
  await assert.rejects(
    reserveRenders(db, request({ pageId: "p" }), LIMITS),
    /Render budget timed out/,
  );
  await assert.rejects(settleRender(db, { id: "s", spentMs: 1 }), /Render budget timed out/);
  db.mode = "fail";
  await assert.rejects(reserveRenders(db, request({ pageId: "p" }), LIMITS), /injected D1 outage/);
  await assert.rejects(settleRender(db, { id: "s", spentMs: 1 }), /injected D1 outage/);
  db.mode = "ok";
  assert.deepEqual(everything(db), before);
});

test("a statement result without a changed-row count is an error, not zero", async (t) => {
  const { db } = await ledger(t);
  await reserveRenders(db, request({ renders: [{ id: "s", theme: "light" }] }), LIMITS);
  const batch = db.batch.bind(db);
  db.batch = async (statements) =>
    (await batch(statements)).map(({ meta, ...result }) => (void meta, result));
  await assert.rejects(
    reserveRenders(db, request({ pageId: "p" }), LIMITS),
    /without its changed-row count/,
  );
  await assert.rejects(settleRender(db, { id: "s", spentMs: 1 }), /without its changed-row count/);
});

test("a settle whose month row is missing throws", async (t) => {
  const { db } = await ledger(t);
  await reserveRenders(db, request({ renders: [{ id: "s", theme: "light" }] }), LIMITS);
  db.rows("DELETE FROM pages_render_budget");
  await assert.rejects(settleRender(db, { id: "s", spentMs: 1 }), /did not predict/);
});

test("a replay must match one whole earlier attempt, render for render", async (t) => {
  const { db } = await ledger(t);
  const spentEverywhere = { budgetMs: 0, agentDaily: 0, cardDaily: 0 };
  const card = (renders, fields = {}) =>
    request({ kind: "card", target: "card", renders, ...fields });
  // Rows from two attempts of the same Page, target, kind, account and hold.
  // `a` sorts before `b`, so the first attempt holds as many rows as are asked.
  const insert = (id, theme, attempt) =>
    db.rows(
      `INSERT INTO pages_render_reservations
         (id, month, day, kind, account, page_id, target, theme, reserved_at, held_ms, reserved_by)
       VALUES (?, '2026-12', '2026-12-06', 'card', 'acct-1', 'page-1', 'card', ?, ?, ?, ?)`,
      id,
      theme,
      NOW,
      HOLD,
      attempt,
    );
  insert("x", "light", "a");
  insert("y", "dark", "a");
  insert("z", "dark", "b");
  // The same two ids with their themes swapped are not the attempt's renders.
  await assert.rejects(
    reserveRenders(
      db,
      card([
        { id: "x", theme: "dark" },
        { id: "y", theme: "light" },
      ]),
      spentEverywhere,
    ),
    /another render or in part/,
  );
  await assert.rejects(
    reserveRenders(
      db,
      card([
        { id: "x", theme: "light" },
        { id: "z", theme: "dark" },
      ]),
      spentEverywhere,
    ),
    /another render or in part/,
  );
  // One asked id matches the first attempt, the other exists for another Page.
  insert("w", "dark", "c");
  db.rows("UPDATE pages_render_reservations SET page_id = 'page-2' WHERE id = 'w'");
  await assert.rejects(
    reserveRenders(
      db,
      card([
        { id: "x", theme: "light" },
        { id: "w", theme: "dark" },
      ]),
      spentEverywhere,
    ),
    /another render or in part/,
  );
  // The first attempt asked whole is a replay.
  assert.deepEqual(
    await reserveRenders(
      db,
      card([
        { id: "x", theme: "light" },
        { id: "y", theme: "dark" },
      ]),
      spentEverywhere,
    ),
    RESERVED,
  );
});
