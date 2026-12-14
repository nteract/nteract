import test from "node:test";
import assert from "node:assert/strict";
import * as A from "@automerge/automerge";
import { textPath } from "./richtext.ts";
import { richFromSource } from "./richtext-test-support.mjs";
import { decode, Table } from "./wordgard-doc.ts";
import {
  computeTableLayout,
  estimateTextWidth,
  shouldPinFirstColumn,
  TABLE_PROSE_WIDTH_PX,
} from "./table-layout.ts";

function tableNode(markdown) {
  const doc = A.change(A.from({ blocks: { one: { markdown } } }), (d) => richFromSource(d, "one"));
  const tree = decode(A.spans(doc, textPath("one"))).doc;
  let found = null;
  tree.iterate((node) => {
    if (node.type === Table.type && !found) {
      found = node;
      return false;
    }
  });
  A.free(doc);
  assert.ok(found, "expected a Table node");
  return found;
}

test("6-column action plan table shrinks tight metadata columns and widens Details", () => {
  const markdown = [
    "| Priority | Status / PR | Action Item | Repo / Surface | Owner | Details |",
    "| --- | --- | --- | --- | --- | --- |",
    '| **P0** | <mark data-color="green">Merged (3 PRs)</mark> | **Fix username/identity normalization & WorkOS display names** | `Kilo-Org/cloud` + `nteract/nteract` | Kyle | Shipped across [nteract#5647](https://github.com/nteract/nteract/pull/5647) (upgrade stale username grant labels), [cloud#14597](https://github.com/Kilo-Org/cloud/pull/14597) (normalize display names), and [cloud#14598](https://github.com/Kilo-Org/cloud/pull/14598) (forward WorkOS display name & picture fail-soft on sign-in resolve) |',
    '| **P0** | <mark data-color="yellow">Pin PR open (cloud#14600)</mark> | **Ship production pages.kiloapps.io deployment & release pins** | `Kilo-Org/cloud` | Kyle | [cloud#14565](https://github.com/Kilo-Org/cloud/pull/14565) (`pages-e8cde70d5555`) & [cloud#14493](https://github.com/Kilo-Org/cloud/pull/14493) merged; [cloud#14600](https://github.com/Kilo-Org/cloud/pull/14600) open to pin `pages-6903c459e2ee` (dataframe height, MCP branding, CIMD docs, #5647, #5648 focus fix) |',
    '| **P1** | <mark data-color="yellow">PR open (#5649)</mark> | **Auto-generated Table of Contents (TOC) projection + Follow Mode** | `nteract/nteract` (`apps/pages`) | Kyle | [nteract#5649](https://github.com/nteract/nteract/pull/5649) implements auto-generated TOC outline, visual thumbnails, presence avatars, and click-to-follow Follow Mode in one PR |',
    '| **P2** | <mark data-color="pink">Ready to farm out</mark> | **Revision history UI** | `nteract/nteract` (`apps/pages`) | TBD | Surface existing Automerge CRDT revision history and per-block attribution in the viewer |',
  ].join("\n");

  const layout = computeTableLayout(tableNode(markdown));
  assert.equal(layout.columns.length, 6);
  assert.equal(
    layout.columns.reduce((sum, c) => sum + c.widthPct, 0),
    100,
  );
  // Tight columns shrink well below the old 16.6% equal split.
  assert.equal(layout.columns[0].role, "tight");
  assert.equal(layout.columns[4].role, "tight");
  assert.ok(layout.columns[0].widthPct <= 10, `Priority got ${layout.columns[0].widthPct}%`);
  assert.ok(layout.columns[4].widthPct <= 10, `Owner got ${layout.columns[4].widthPct}%`);
  // Details gets the dominant share of width.
  assert.equal(layout.columns[5].role, "prose");
  assert.ok(layout.columns[5].widthPct >= 30, `Details got ${layout.columns[5].widthPct}%`);
  // Repo / Surface keeps `nteract/nteract` unbroken on one line.
  const slugWidth = estimateTextWidth("nteract/nteract", {
    weight: 400,
    italic: false,
    mono: true,
  });
  assert.ok(
    layout.columns[3].minPx >= slugWidth + 24,
    `Repo minPx ${layout.columns[3].minPx} should fit nteract/nteract (${Math.ceil(slugWidth + 24)})`,
  );
  // Dense 6-column table prefers wide breakout and establishes a mobile scroll floor.
  assert.equal(layout.prefersWide, true);
  assert.ok(layout.minWidthPx >= 640, `expected readable scroll floor, got ${layout.minWidthPx}`);
  assert.equal(layout.minWidthPx % 16, 0, "scroll floor is quantized to 16px steps");
});

test("compact 2-column table stays inside prose measure with no mobile scroll floor", () => {
  const layout = computeTableLayout(
    tableNode("| Key | Value |\n| --- | --- |\n| Host | Local |\n| Mode | Read |"),
  );
  assert.equal(layout.columns.length, 2);
  assert.equal(
    layout.columns.reduce((sum, c) => sum + c.widthPct, 0),
    100,
  );
  assert.equal(layout.prefersWide, false);
  assert.equal(layout.minWidthPx, 0);
});

test("empty cells, line breaks, inline icons, and math measure deterministically", () => {
  const layout = computeTableLayout(
    tableNode(
      "| Col A | Col B | Col C |\n| --- | --- | --- |\n| | First line<br>Second line | $x^2 + y^2$ |\n| Ok | | Short |",
    ),
  );
  assert.equal(layout.columns.length, 3);
  assert.equal(
    layout.columns.reduce((sum, c) => sum + c.widthPct, 0),
    100,
  );
  assert.ok(layout.columns.every((c) => Number.isInteger(c.widthPct) && c.widthPct >= 5));
});

test("custom TextMeasurer overrides Tier 0 character estimates", () => {
  const node = tableNode("| Short | Long column header |\n| --- | --- |\n| a | some body text |");
  const measured = computeTableLayout(node, {
    measure: (text) => text.length * 10,
  });
  assert.equal(measured.columns.length, 2);
  assert.ok(measured.columns[1].idealPx > measured.columns[0].idealPx);
});

test("ragged rows, all-empty body cells, and 12+ column tables quantize cleanly to 100%", () => {
  // All-empty body cells fall back cleanly to header measurements.
  const emptyBody = computeTableLayout(
    tableNode("| Priority | Description | Owner |\n| --- | --- | --- |\n| | | |\n| | | |"),
  );
  assert.equal(emptyBody.columns.length, 3);
  assert.equal(
    emptyBody.columns.reduce((sum, c) => sum + c.widthPct, 0),
    100,
  );
  assert.ok(emptyBody.columns.every((c) => Number.isInteger(c.widthPct) && c.widthPct >= 5));

  // 12-column dense table exercises baseMinPct = 3 and floor-sum scaling past 96%.
  const headers = Array.from({ length: 12 }, (_, i) => `Column_${i + 1}`);
  const sep = Array.from({ length: 12 }, () => "---");
  const values = Array.from({ length: 12 }, (_, i) => `pkg-name/module-${i + 1}`);
  const wide12 = computeTableLayout(
    tableNode(`| ${headers.join(" | ")} |\n| ${sep.join(" | ")} |\n| ${values.join(" | ")} |`),
  );
  assert.equal(wide12.columns.length, 12);
  assert.equal(
    wide12.columns.reduce((sum, c) => sum + c.widthPct, 0),
    100,
  );
  assert.ok(wide12.columns.every((c) => Number.isInteger(c.widthPct) && c.widthPct >= 1));
  assert.equal(wide12.prefersWide, true);
  assert.ok(
    wide12.minWidthPx > 960,
    `12-column table should scroll past prose (${wide12.minWidthPx})`,
  );

  // Ragged table with fewer cells in a body row than in the header.
  const raggedDoc = tableNode("| A | B | C | D |\n| --- | --- | --- | --- |\n| 1 | 2 |");
  const ragged = computeTableLayout(raggedDoc);
  assert.equal(ragged.columns.length, 4);
  assert.equal(
    ragged.columns.reduce((sum, c) => sum + c.widthPct, 0),
    100,
  );
});

test("estimateTextWidth treats digits as tabular-nums so 1 matches 0-9", () => {
  const style = { weight: 400, italic: false, mono: false };
  assert.equal(estimateTextWidth("$1,111,111", style), estimateTextWidth("$8,888,888", style));
  assert.ok(
    estimateTextWidth("$5,317,989", style) >= 82,
    `expected tabular currency estimate >= 82px, got ${estimateTextWidth("$5,317,989", style)}`,
  );
});

test("currency columns shrink adjacent prose so dollar amounts fit on one line", () => {
  const awards = [
    "| CDE award | Elementary | High | Combined | Schedule |",
    "| --- | ---: | ---: | ---: | --- |",
    "| 2026–27 Student Support and Professional Development Discretionary | $1,624,223 | $3,693,766 | $5,317,989 | [Allocation](https://example.com), [first apportionment](https://example.com) |",
    "| 2026–27 Learning Recovery restoration | $159,911 | $325,761 | $485,672 | [Apportionment](https://example.com) |",
    "| 2025–26 Learning Recovery restoration | $79,788 | $162,540 | $242,328 | [Apportionment](https://example.com) |",
    "| 2025–26 Student Support and Professional Development Discretionary | $533,365 | $1,247,610 | $1,780,975 | [Allocation](https://example.com) |",
  ].join("\n");

  const layout = computeTableLayout(tableNode(awards));
  assert.equal(layout.columns.length, 5);
  assert.equal(
    layout.columns.reduce((sum, c) => sum + c.widthPct, 0),
    100,
  );
  // Prose title column yields width below 50% so all three dollar columns stay unbroken.
  assert.ok(layout.columns[0].widthPct <= 46, `CDE award got ${layout.columns[0].widthPct}%`);
  const moneyPx = estimateTextWidth("$5,317,989", { weight: 400, italic: false, mono: false }) + 24;
  for (const colIdx of [1, 2, 3]) {
    const col = layout.columns[colIdx];
    const widthAtProse = (TABLE_PROSE_WIDTH_PX * col.widthPct) / 100;
    const widthAtNarrowFit = (840 * col.widthPct) / 100;
    assert.ok(
      col.minPx >= moneyPx,
      `col ${colIdx} minPx (${col.minPx}) should fit $5,317,989 (${Math.ceil(moneyPx)})`,
    );
    assert.ok(
      widthAtProse >= col.minPx,
      `col ${colIdx} at prose width (${widthAtProse}px) must stay >= minPx (${col.minPx}px)`,
    );
    assert.ok(
      widthAtNarrowFit >= moneyPx,
      `col ${colIdx} at 840px fit (${widthAtNarrowFit}px) should fit $5,317,989 (${Math.ceil(moneyPx)})`,
    );
  }
  const scheduleWordPx =
    estimateTextWidth("Apportionment", { weight: 400, italic: false, mono: false }) + 24;
  assert.ok(
    (TABLE_PROSE_WIDTH_PX * layout.columns[4].widthPct) / 100 >= scheduleWordPx,
    `Schedule col should fit "Apportionment" unbroken at prose width`,
  );
});

test("numeric column detection handles negative currency, placeholders, long headers, and prose with numbers", () => {
  // Long headers over compact currency + em-dash placeholders do not turn into prose columns.
  const forecast = computeTableLayout(
    tableNode(
      [
        "| Joint General Fund, September 2026 vintage | Revenue less spending, before other financing | Net change after other financing |",
        "| --- | ---: | ---: |",
        "| FY 2025–26 unaudited actuals | −$6.246M | −$4.885M |",
        "| FY 2026–27 projected | −$9.187M | −$6.001M |",
        "| FY 2027–28 projected | — | −$8.793M |",
        "| FY 2028–29 projected | — | −$10.019M |",
      ].join("\n"),
    ),
  );
  assert.notEqual(forecast.columns[1].role, "prose");
  assert.notEqual(forecast.columns[2].role, "prose");
  assert.ok(forecast.columns[0].widthPct >= 50, `label col got ${forecast.columns[0].widthPct}%`);

  // Dollar amounts embedded in sentences stay prose, not numeric.
  const cohorts = computeTableLayout(
    tableNode(
      [
        "| Program | Verified district award or payment | Balance or next check |",
        "| --- | ---: | --- |",
        "| Learning Recovery, original cohort | $5,063,569 initially apportioned, less $724,792 recovered, leaving **$4,338,777** before restorations | Add the two later restorations to get **$5,066,777 cumulative net award**, not remaining balance. |",
        "| Arts, Music and Instructional Materials | **$3,648,689** total from FY 2022–23 appropriation, including **$1,757,175** second payment in FY 2023–24 | $219,874.89 joint restricted balance June 2024; no balance listed June 2025. |",
      ].join("\n"),
    ),
  );
  assert.equal(cohorts.columns[1].role, "prose");
  assert.ok(cohorts.columns[1].widthPct >= 35, `prose col got ${cohorts.columns[1].widthPct}%`);

  // Abbreviated millions beside a long classification column stay unbroken.
  const reserves = computeTableLayout(
    tableNode(
      [
        "| FY 2025–26 ending balance | Amount | Reported classification |",
        "| --- | ---: | --- |",
        "| Fund 17, noncapital reserve | $6.007M | $5.505M committed, including legal, technology, curriculum, transportation and future mental-health spending; $0.502M assigned; no unassigned balance |",
        "| Fund 20, postemployment benefits | $4.506M | All assigned to postemployment benefits; no unassigned balance |",
        "| Fund 40, capital outlay | $22.255M | $22,254,791.68 restricted; $60.51 assigned; no unassigned balance |",
      ].join("\n"),
    ),
  );
  const amountPx = estimateTextWidth("$22.255M", { weight: 400, italic: false, mono: false }) + 24;
  assert.ok((TABLE_PROSE_WIDTH_PX * reserves.columns[1].widthPct) / 100 >= amountPx);
});

test("shouldPinFirstColumn only pins compact index columns that leave readable scroll space", () => {
  // Compact index columns pin cleanly on mobile and tablet widths.
  assert.equal(shouldPinFirstColumn(77, 358), true);
  assert.equal(shouldPinFirstColumn(108, 358), true);
  assert.equal(shouldPinFirstColumn(132, 550), true);
  // Wide descriptive first columns (e.g. CDE award) never pin and block scrolling.
  assert.equal(shouldPinFirstColumn(390, 358), false);
  assert.equal(shouldPinFirstColumn(245, 358), false);
  assert.equal(shouldPinFirstColumn(180, 720), false);
  // Borderline first column unpins on a narrow phone when >35% of viewport or <220px left.
  assert.equal(shouldPinFirstColumn(132, 358), false);
  assert.equal(shouldPinFirstColumn(110, 320), false);
  // Invalid or zero measurements never pin.
  assert.equal(shouldPinFirstColumn(0, 358), false);
  assert.equal(shouldPinFirstColumn(80, 0), false);
});

test("dense 6-column prose table preserves unbreakable words and differentiates prose lengths at fit width", () => {
  const markdown = [
    "| \\# | Experiment | Arms | Metrics | Splits and trials | Adopt if |",
    "| --- | --- | --- | --- | --- | --- |",
    "| **1. Recommended first run** | Offline evolution of `/llms/views.txt` and `/llms/figures.txt` from full failure traces (the sibling's pilot), on the weaker model where headroom exists | A: current guides. B: guides after 3–5 offline iterations on the dev slice. C: A with best-of-k at inference, deterministic selection by `HeadlessRenderVerifier`, with k set so total tokens (search plus holdout runs for B) match | Holdout pass rate; Chromium render pass rate; tokens per task; B's one-off search tokens | Search on the PageBench dev slice only. Score on frozen holdouts `v6.2-hard`, `SF18`, `C1–C7`. Same `k` as the existing protocol; paired bootstrap on per-task differences | B beats A on holdout by more than the bootstrap interval, render pass does not fall, and B is no worse than C at matched tokens. Report B's break-even number of deployments |",
    "| 2\\. Pre-rollout gate for guide edits | Port the `SurfaceSpec` idea to `llms_override_dir`: byte cap on each file, balanced code fences, zero dead `/llms/*` links, `check-view.mjs` passes | A: run every proposed edit. B: gate first. | Fraction of proposals the gate rejects; fraction of A's failed rollouts that the gate would have caught; rollouts saved | 20 or more proposals from experiment 1's proposer on the dev slice; no holdout use | Gate catches most edits that later fail the render verifier, with no rejected edit that would have passed |",
    "| 3\\. Trace fidelity floor | Test the code's claim that observation truncation under 10,000 characters makes proposers fabricate defects (`spec.py` L163 rejects it) on our traces | Proposer input truncated per observation at 2,000, 10,000 and 50,000 characters, same failure traces | Share of diagnosed defects confirmed by a deterministic re-check (render JSON, `check-view.mjs`); downstream dev pass rate | About 30 failure traces from `pageling-1.2-mini`, 3 proposer samples each; holdout untouched | Confirmed-defect share rises with the floor; otherwise keep the cheaper floor |",
  ].join("\n");

  const layout = computeTableLayout(tableNode(markdown));
  assert.equal(layout.columns.length, 6);
  assert.equal(
    layout.columns.reduce((sum, c) => sum + c.widthPct, 0),
    100,
  );
  assert.ok(layout.minWidthPx <= TABLE_PROSE_WIDTH_PX);

  const px = (colIndex) => (TABLE_PROSE_WIDTH_PX * layout.columns[colIndex].widthPct) / 100;
  const recommendedNeed =
    estimateTextWidth("Recommended", { weight: 700, italic: false, mono: false }) + 24;
  const overrideDirNeed =
    estimateTextWidth("llms_override_dir", { weight: 400, italic: false, mono: true }) +
    estimateTextWidth(":", { weight: 400, italic: false, mono: false }) +
    24;
  const verifierNeed =
    estimateTextWidth("HeadlessRenderVerifier", { weight: 400, italic: false, mono: true }) + 24;

  assert.ok(
    px(0) >= recommendedNeed,
    `col 0 (${px(0)}px) should keep bold "Recommended" (${Math.ceil(recommendedNeed)}px) unbroken`,
  );
  assert.ok(
    px(1) >= overrideDirNeed,
    `col 1 (${px(1)}px) should keep "llms_override_dir:" (${Math.ceil(overrideDirNeed)}px) unbroken`,
  );
  assert.ok(
    px(2) >= verifierNeed,
    `col 2 (${px(2)}px) should keep "HeadlessRenderVerifier" (${Math.ceil(verifierNeed)}px) unbroken`,
  );
  // Longer prose columns outsize shorter prose columns instead of tying at a flat ceiling.
  assert.ok(
    layout.columns[2].widthPct > layout.columns[3].widthPct,
    `Arms (${layout.columns[2].widthPct}%) should outsize Metrics (${layout.columns[3].widthPct}%)`,
  );
  assert.ok(
    layout.columns[1].widthPct > layout.columns[3].widthPct,
    `Experiment (${layout.columns[1].widthPct}%) should outsize Metrics (${layout.columns[3].widthPct}%)`,
  );
});

test("small-table token floors keep the widest unbreakable word and sublinear prose distinguishes long columns", () => {
  // 2-row table must not drop its longest word when computing the P90 token floor.
  const twoRow = computeTableLayout(
    tableNode(
      [
        "| Label | Long explanation |",
        "| --- | --- |",
        "| Ok | " +
          "Detailed analysis across multiple benchmark runs and holdouts. ".repeat(5) +
          " |",
        "| **Recommended** | " +
          "More thorough commentary covering deployment trade-offs. ".repeat(5) +
          " |",
      ].join("\n"),
    ),
  );
  const recommendedNeed =
    estimateTextWidth("Recommended", { weight: 700, italic: false, mono: false }) + 24;
  assert.ok(
    (TABLE_PROSE_WIDTH_PX * twoRow.columns[0].widthPct) / 100 >= recommendedNeed,
    `2-row label col (${twoRow.columns[0].widthPct}%) should fit "Recommended" unbroken`,
  );

  // Two prose columns both exceeding 780px single-line width still diverge proportionally.
  const twoProse = computeTableLayout(
    tableNode(
      [
        "| Shorter prose | Much longer prose |",
        "| --- | --- |",
        `| ${"Brief summary of the test outcome and baseline metric. ".repeat(3)} | ${"Extensive methodology notes covering split boundaries, paired bootstrap confidence intervals, and full failure trace inspection. ".repeat(5)} |`,
      ].join("\n"),
    ),
  );
  assert.ok(
    twoProse.columns[1].widthPct > twoProse.columns[0].widthPct + 5,
    `longer prose (${twoProse.columns[1].widthPct}%) should beat shorter prose (${twoProse.columns[0].widthPct}%)`,
  );
});

test("numeric defaultAlign right-aligns quantities while keeping first-column solo integers left-aligned", () => {
  // First column of solo integers (1, 2, 3, 4) acts as a categorical/index label -> left.
  const indexed = computeTableLayout(
    tableNode(
      [
        "| # | Model | Pass rate | Tokens |",
        "| --- | --- | --- | --- |",
        "| 1 | Alpha | 93.3% | 1,420 |",
        "| 2 | Beta | 88.0% | 980 |",
        "| 3 | Gamma | 91.5% | 1,105 |",
        "| 4 | Delta | — | 850 |",
      ].join("\n"),
    ),
  );
  assert.equal(indexed.columns[0].defaultAlign, undefined);
  assert.equal(indexed.columns[1].defaultAlign, undefined);
  assert.equal(indexed.columns[2].defaultAlign, "right");
  assert.equal(indexed.columns[3].defaultAlign, "right");

  // First-column years and bare counts stay left by default; non-first count columns right-align.
  const years = computeTableLayout(
    tableNode(
      [
        "| Year | Revenue | Headcount |",
        "| --- | --- | --- |",
        "| 2024 | $1.2M | 12 |",
        "| 2025 | $2.4M | 28 |",
        "| 2026 | $4.1M | 45 |",
      ].join("\n"),
    ),
  );
  assert.equal(years.columns[0].defaultAlign, undefined);
  assert.equal(years.columns[1].defaultAlign, "right");
  assert.equal(years.columns[2].defaultAlign, "right");

  // Formatted currency/percentage quantities in column 0 still right-align by default.
  const leadingCurrency = computeTableLayout(
    tableNode(
      [
        "| Amount | Category |",
        "| --- | --- |",
        "| $1,240.00 | Housing |",
        "| $85.50 | Utilities |",
      ].join("\n"),
    ),
  );
  assert.equal(leadingCurrency.columns[0].defaultAlign, "right");
  assert.equal(leadingCurrency.columns[1].defaultAlign, undefined);

  // Mixed bare integer + formatted quantity in column 0 right-aligns (not an index column).
  const mixedFirst = computeTableLayout(
    tableNode(
      [
        "| Value | Label |",
        "| --- | --- |",
        "| 1 | Base |",
        "| 2 | Step |",
        "| $3.50 | Premium |",
      ].join("\n"),
    ),
  );
  assert.equal(mixedFirst.columns[0].defaultAlign, "right");

  // Bare integer counts stay left in column 0 but right-align in non-first columns.
  const leadingCounts = computeTableLayout(
    tableNode(
      [
        "| # of fruits | Fruit |",
        "| --- | --- |",
        "| 12 | Apple |",
        "| 4 | Banana |",
        "| 108 | Cherry |",
      ].join("\n"),
    ),
  );
  assert.equal(leadingCounts.columns[0].defaultAlign, undefined);

  const trailingCounts = computeTableLayout(
    tableNode(
      [
        "| Fruit | # of fruits |",
        "| --- | --- |",
        "| Apple | 12 |",
        "| Banana | 4 |",
        "| Cherry | 108 |",
      ].join("\n"),
    ),
  );
  assert.equal(trailingCounts.columns[0].defaultAlign, undefined);
  assert.equal(trailingCounts.columns[1].defaultAlign, "right");
});

test("quantizePercentages demotes excess strictCeil floors cleanly when many columns have hard token floors", () => {
  // 8 columns each with an unbreakable CamelCase identifier forces floorSum > 100
  // and exercises selective strictCeil demotion while keeping percentages summing to 100.
  const dense = computeTableLayout(
    tableNode(
      [
        "| ColA | ColB | ColC | ColD | ColE | ColF | ColG | ColH |",
        "| --- | --- | --- | --- | --- | --- | --- | --- |",
        "| `LongIdentifierAlpha` notes | `LongIdentifierBeta` notes | `LongIdentifierGamma` notes | `LongIdentifierDelta` notes | `LongIdentifierEpsilon` notes | `LongIdentifierZeta` notes | `LongIdentifierEta` notes | `LongIdentifierTheta` plus extra prose description that wraps over multiple lines |",
        "| `AnotherLongIdentifier` | `SecondLongIdentifier` | `ThirdLongIdentifier` | `FourthLongIdentifier` | `FifthLongIdentifier` | `SixthLongIdentifier` | `SeventhLongIdentifier` | `EighthLongIdentifier` with additional narrative details |",
      ].join("\n"),
    ),
  );
  assert.equal(dense.columns.length, 8);
  assert.equal(
    dense.columns.reduce((sum, c) => sum + c.widthPct, 0),
    100,
  );
  for (const col of dense.columns) {
    assert.ok(col.widthPct >= 10, `expected balanced width >= 10%, got ${col.widthPct}%`);
  }
});
