// Browser smoke for trusted inline components (viewer/wordgard-components.ts)
// against a running local server: builds a Page whose prose and table cells
// hold <Sparkline /> and <Stat />, checks what they draw, replaces their source
// while the Page is open, and takes screenshots. The numbers are made up.
//
//   PAGES_ORIGIN=http://localhost:9894 PAGES_SCREENSHOTS=/tmp/out \
//     node scripts/components-smoke.mjs
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { expect } from "@playwright/test";
import { launchSmokeBrowser, signIn, smokeEnv, tool } from "./smoke-harness.ts";

const { origin, output } = await smokeEnv();
const MODELS = { Sol: [0.41, 0.03], Terra: [0.58, 0.012], Luna: [0.74, -0.006] };
const DAYS = 14;

/** Daily pass rates for three invented models, as CSV. */
function runs(days) {
  const lines = ["day,model,pass,cost"];
  for (let day = 1; day <= days; day++)
    for (const [model, [start, slope]] of Object.entries(MODELS)) {
      const wobble = Math.sin(day * (model.length + 1.7)) * 0.03;
      const pass = Math.min(0.99, start + slope * (day - 1) + wobble);
      lines.push(`${day},${model},${pass.toFixed(3)},${(12 + day * slope * 40).toFixed(2)}`);
    }
  return `${lines.join("\n")}\n`;
}

const MARKDOWN = [
  'Sol passes <Stat source="runs" column="pass" where="model=Sol" by="day" format="percent" /> of its tasks today, and it has been climbing <Sparkline source="runs" column="pass" where="model=Sol" by="day" color="success" /> for two weeks. Across every model the mean is <Stat source="runs" column="pass" agg="mean" format="percent" /> over <Stat source="runs" column="pass" agg="count" /> runs.',
  "",
  "| Model | Two weeks | Latest | Best | Cost |",
  "| --- | --- | ---: | ---: | --- |",
  ...Object.keys(MODELS).map(
    (model) =>
      `| ${model} | <Sparkline source="runs" column="pass" where="model=${model}" by="day" /> | <Stat source="runs" column="pass" where="model=${model}" by="day" format="percent" /> | <Stat source="runs" column="pass" where="model=${model}" agg="max" format="percent" /> | <Sparkline source="runs" column="cost" where="model=${model}" by="day" type="bar" color="muted" /> |`,
  ),
  "",
  '## <Stat channel="demo.count" /> runs in <Text channel="demo.region" weight="normal" />',
  "",
  'Selected region: <Text channel="demo.region" weight="bold" color="info" />. Latest model: <Text source="runs" column="model" by="day" />.',
  "",
  'A source that isn\'t here draws a dash with the reason on hover: <Sparkline source="nowhere" column="pass" />.',
].join("\n");

const browser = await launchSmokeBrowser();
try {
  const page = await signIn(browser, origin, "dev@localhost");
  const call = async (operation, args) => {
    const answer = await tool(page, operation, args);
    assert.equal(answer.status, 200, `${operation}: ${JSON.stringify(answer.body)}`);
    return answer.body;
  };
  const created = await call("create_page", {
    title: "Trusted components",
    markdown: MARKDOWN,
    nonce: randomUUID(),
  });
  const pageId = created.page_id;
  const upload = async (csv) => {
    const answer = await page.evaluate(
      async ({ url, body }) => {
        const response = await fetch(url, {
          method: "POST",
          headers: { "Content-Type": "text/csv" },
          body,
        });
        return { status: response.status, body: await response.json() };
      },
      { url: `/api/pages/${pageId}/assets`, body: csv },
    );
    assert.ok([200, 201].includes(answer.status), JSON.stringify(answer.body));
    return answer.body.asset_id;
  };
  let sourceRevision = null;
  const setRuns = async (days) => {
    const { revision } = await call("read_page", { page_id: pageId });
    await call("edit_page", {
      page_id: pageId,
      revision,
      nonce: randomUUID(),
      operations: [
        {
          op: "set_source",
          source_id: "runs",
          name: "Eval runs",
          asset_id: await upload(runs(days)),
          source_revision: sourceRevision,
        },
      ],
    });
    const { sources } = await call("read_page", { page_id: pageId, sources: true });
    sourceRevision = sources[0].source_revision;
  };
  await setRuns(DAYS);

  await page.setViewportSize({ width: 1280, height: 760 });
  await page.goto(`${origin}/p/${pageId}`);
  const figures = page.locator(".pages-component-figure");
  await expect(figures).toHaveCount(21);
  await expect(page.locator('.pages-component-figure[data-state="drawn"]')).toHaveCount(17, {
    timeout: 20_000,
  });
  await expect(figures.last()).toHaveAttribute("title", "This Page has no nowhere source.");
  assert.equal(await page.locator(".wordgard-document iframe").count(), 0, "no iframe");
  // A Page with no module view still requests pages.state when the Stat mounts.
  const shared = figures.nth(16);
  await expect(shared).toHaveText("–");
  const { revision } = await call("read_page", { page_id: pageId });
  const update = async (change, channel = "demo.count") =>
    call("edit_page", {
      page_id: pageId,
      revision,
      nonce: randomUUID(),
      operations: [{ op: "set_view_state", channel, ...change }],
    });
  await update({ patch: { value: 0 } });
  await expect(shared).toHaveText("0");
  await update({ patch: { value: 12 } });
  await expect(shared).toHaveText("12");
  const region = figures.nth(18);
  await update({ patch: { value: "<b>West</b>" } }, "demo.region");
  await expect(region).toHaveText("<b>West</b>");
  await expect(region.locator("b")).toHaveCount(0);
  await update({ patch: { value: "North America" } }, "demo.region");
  await expect(figures.nth(17)).toHaveText("North America");
  await expect(region).toHaveCSS("font-weight", "700");
  await expect(figures.nth(17)).toHaveCSS("font-weight", "400");
  await expect(figures.nth(19)).toHaveText("Luna");
  const heading = page
    .locator(".wordgard-document h2")
    .filter({ has: page.locator(".pages-component-figure") });
  await expect(shared).toHaveCSS(
    "font-size",
    await heading.evaluate((el) => getComputedStyle(el).fontSize),
  );
  const count = figures.nth(3);
  await expect(count).toHaveText("42");
  await page.screenshot({ path: path.join(output, "components-light.png") });

  const started = Date.now();
  await setRuns(DAYS + 6);
  await expect(count).toHaveText("60");
  const live = Date.now() - started;
  await page.screenshot({ path: path.join(output, "components-live.png") });

  await page.emulateMedia({ colorScheme: "dark" });
  await page.waitForTimeout(300);
  await page.screenshot({ path: path.join(output, "components-dark.png") });
  await page.emulateMedia({ colorScheme: "light" });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(300);
  await page.screenshot({ path: path.join(output, "components-phone.png") });

  await page.emulateMedia({ colorScheme: "dark" });
  await page.waitForTimeout(300);
  await page.screenshot({ path: path.join(output, "components-phone-dark.png") });
  await page.reload();
  await expect(shared).toHaveText("12");
  await update({ reset: ["value"] });
  await expect(shared).toHaveText("–");
  const markdown = JSON.stringify(await call("read_page", { page_id: pageId }));
  assert.ok(markdown.includes("<Sparkline source="), "agents read the tag back");
  console.log(JSON.stringify({ page: `${origin}/p/${pageId}`, liveUpdateMs: live }));
} finally {
  await browser.close();
}
