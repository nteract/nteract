// How large an inline keyed table can get: agent write and read time, first
// open, typing latency and a person's row insert at several sizes. Records
// timings and gates on nothing.
//
//   PAGES_PORT=9914 pnpm run dev
//   PAGES_ORIGIN=http://localhost:9914 node --import tsx scripts/keyed-tables-benchmark.mjs
//
// PAGES_BENCH_SIZES takes rows x columns, such as 1683x25, which takes about
// two minutes and so isn't in the default set.
import assert from "node:assert/strict";
import { launchSmokeBrowser, localSmokeOrigin, signIn, tool } from "./smoke-harness.ts";

const origin = localSmokeOrigin(process.env.PAGES_ORIGIN || "http://localhost:9914");
const sizes = (process.env.PAGES_BENCH_SIZES || "50x12,300x12,300x25")
  .split(",")
  .map((size) => size.split("x").map(Number));
const KEYS = Number(process.env.PAGES_BENCH_KEYS || 20);
// Fewer cells per request than the 900 KiB change limit takes.
const SEED_CELLS = 4000;

const quantile = (values, q) =>
  [...values].sort((a, b) => a - b)[Math.min(values.length - 1, Math.floor(values.length * q))];
const round = (value) => Math.round(value * 10) / 10;
const timed = async (run) => {
  const start = performance.now();
  const value = await run();
  return [round(performance.now() - start), value];
};

/** Print each number as it lands: the largest tables take minutes. */
const note = (table, name, value) => console.error(`${table} ${name} ${value}`);

const browser = await launchSmokeBrowser();
try {
  const page = await signIn(browser, origin, "dev@localhost");
  const call = async (operation, args) => {
    const { status, body } = await tool(page, operation, args);
    assert.equal(status, 200, `${operation}: ${JSON.stringify(body).slice(0, 400)}`);
    return body;
  };
  const results = [];
  for (const [rows, columns] of sizes) {
    const table = `${rows}x${columns}`;
    const names = Array.from({ length: columns }, (_, i) => (i ? `Column ${i}` : "ID"));
    // Two cells in five are empty, as in the data that prompted this.
    const record = (row) =>
      Object.fromEntries(
        names.flatMap((name, c) =>
          !c
            ? [[name, `ROW-${row}`]]
            : (row * 7 + c * 3) % 5 < 2
              ? []
              : [[name, c % 3 ? `value ${row}.${c}` : row * c]],
        ),
      );
    let { page_id, revision } = await call("create_page", {
      title: `Bench ${rows}x${columns}`,
      markdown: `Intro\n\n| ${names.join(" | ")} |\n|${" --- |".repeat(columns)}`,
      nonce: crypto.randomUUID(),
    });
    const outline = await call("read_page", { page_id, include_content: false, outline: "nodes" });
    const node_id = outline.outline.entries.find((entry) => entry.type === "table").node_id;
    const edit = async (operations) => {
      const body = await call("edit_page", {
        page_id,
        revision,
        nonce: crypto.randomUUID(),
        operations,
      });
      revision = body.revision;
      return body;
    };
    const batch = Math.floor(SEED_CELLS / columns);
    let seconds = 0;
    for (let at = 0; at < rows; at += batch) {
      const batchRows = Array.from({ length: Math.min(batch, rows - at) }, (_, i) =>
        record(at + i),
      );
      const [ms] = await timed(() =>
        edit([{ op: "upsert_rows", node_id, ...(at ? {} : { key: "ID" }), rows: batchRows }]),
      );
      seconds += ms / 1000;
    }
    const middle = Math.floor(rows / 2);
    const one = [];
    for (let i = 0; i < 5; i++)
      one.push(
        (
          await timed(() =>
            edit([
              {
                op: "patch_rows",
                node_id,
                rows: [{ ID: `ROW-${middle}`, "Column 1": `edit ${i}` }],
              },
            ]),
          )
        )[0],
      );
    // The same write from a revision the Page has moved past.
    const base = revision;
    await edit([{ op: "patch_rows", node_id, rows: [{ ID: "ROW-1", "Column 2": "moved" }] }]);
    revision = base;
    const [stale] = await timed(() =>
      edit([{ op: "patch_rows", node_id, rows: [{ ID: `ROW-${middle}`, "Column 1": "stale" }] }]),
    );
    const rewrite = Array.from({ length: Math.min(rows, 100) }, (_, i) => ({
      ID: `ROW-${i}`,
      "Column 4": `bulk ${i}`,
    }));
    const [hundred] = await timed(() => edit([{ op: "patch_rows", node_id, rows: rewrite }]));
    note(table, "write one, stale, 100", [quantile(one, 0.5), stale, hundred].join(" "));
    const reads = [];
    for (let i = 0; i < 3; i++)
      reads.push(
        (await timed(() => call("read_page", { page_id, rows: { where: { ID: `ROW-${i}` } } })))[0],
      );

    // A context of its own: no local copy, and nothing else on the main thread.
    const tab = await (
      await browser.newContext({ storageState: await page.context().storageState() })
    ).newPage();
    const cells = tab.locator("article wg-content tr");
    const [open] = await timed(async () => {
      await tab.goto(`${origin}/p/${page_id}`);
      await tab.waitForFunction(
        (count) =>
          document.querySelectorAll('article wg-content[contenteditable="true"] tr').length >=
          count,
        rows + 1,
        { timeout: 120_000, polling: 50 },
      );
    });
    note(table, "open", open);
    await tab.waitForTimeout(1500);
    const target = cells.nth(Math.min(rows, 20)).locator("td").nth(1);
    await target.click();
    await tab.waitForTimeout(200);
    // Key press to the end of the frame that shows the letter, one key at a
    // time so a slow one doesn't queue the next.
    const keystrokes = [];
    for (let i = 0; i < KEYS; i++) {
      await tab.evaluate(() => {
        globalThis.pressed = new Promise((done) =>
          addEventListener(
            "keydown",
            () => {
              const start = performance.now();
              requestAnimationFrame(() => {
                const channel = new MessageChannel();
                channel.port1.onmessage = () => done(performance.now() - start);
                channel.port2.postMessage(0);
              });
            },
            { once: true, capture: true },
          ),
        );
      });
      await tab.keyboard.press("x");
      keystrokes.push(await tab.evaluate(() => globalThis.pressed));
      await tab.waitForTimeout(30);
    }
    note(table, "keys", keystrokes.map(Math.round).join(" "));
    // An agent's one-cell write reaching this tab, from request to screen.
    const seen = await call("read_page", { page_id, rows: { where: { ID: "ROW-3" } } });
    revision = seen.revision;
    const [live] = await timed(async () => {
      await edit([{ op: "patch_rows", node_id, rows: [{ ID: "ROW-3", "Column 2": "arrived" }] }]);
      await tab.waitForFunction(
        () =>
          document.querySelectorAll("article wg-content tr")[4]?.cells[2].textContent === "arrived",
        undefined,
        { timeout: 20_000, polling: 20 },
      );
    });
    await target.click();
    await tab.keyboard.press("Alt+F10");
    await tab.getByRole("button", { name: "Insert", exact: true }).click();
    const [insert] = await timed(async () => {
      await tab.getByRole("menuitem", { name: "Insert row below", exact: true }).click();
      await tab.waitForFunction(
        (count) => document.querySelectorAll("article wg-content tr").length >= count,
        rows + 2,
        { timeout: 20_000, polling: 20 },
      );
    });
    const sort = tab.getByLabel("Sort rows by");
    const [sorting] = await timed(async () => {
      await sort.selectOption({ label: "Column 1" });
      await tab.evaluate(
        () => new Promise((done) => requestAnimationFrame(() => setTimeout(done))),
      );
    });
    const result = {
      table,
      seed_s: round(seconds),
      write_one_ms: quantile(one, 0.5),
      write_stale_ms: stale,
      write_100_ms: hundred,
      read_one_ms: quantile(reads, 0.5),
      open_ms: open,
      key_p50_ms: round(quantile(keystrokes, 0.5)),
      key_p95_ms: round(quantile(keystrokes, 0.95)),
      agent_to_screen_ms: live,
      person_row_insert_ms: insert,
      sort_ms: sorting,
    };
    results.push(result);
    console.log(JSON.stringify(result));
    await tab.context().close();
  }
  console.table(results);
} finally {
  await browser.close();
}
