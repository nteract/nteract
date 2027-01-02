import { SourceUnavailable } from "./page-source-store.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { BehaviorSubject } from "rxjs";
import {
  MAX_STEPS,
  componentRows,
  componentShape,
  formatStat,
  reduceSteps,
} from "./component-data.ts";
import { componentView$, drawComponent } from "./wordgard-components.ts";
import { createLocalViewState } from "./local-view-state.ts";
import { clearLocalView, patchLocalView } from "./local-view-state-view.ts";
import { channelStateKey } from "../shared/view-state.ts";
import { ProfileClient } from "./profile-client.ts";
import { createPageMentionContext } from "./mention-context.ts";
import { agentPictureKey } from "../shared/agent-avatars.ts";

test("a channel Stat follows only its live numeric value, including zero and reset", () => {
  const stateDoc$ = new BehaviorSubject(undefined);
  const seen = [];
  const sub = componentView$(
    { name: "Stat", attrs: { channel: "demo.rate", format: "percent" } },
    null,
    { stateDoc$ },
  ).subscribe((view) => seen.push(view.shape?.text ?? view.state));
  for (const value of ["0", "0.25", "0.25", '"0.25"', "null", "1", undefined])
    stateDoc$.next({ values: { "channel/demo.rate/1": value, "channel/other/1": "9" } });
  sub.unsubscribe();
  assert.equal(stateDoc$.observed, false);
  assert.deepEqual(seen, [
    "waiting",
    "unavailable",
    "0%",
    "25%",
    "unavailable",
    "unavailable",
    "100%",
    "unavailable",
  ]);
});

const set = {
  numRows: 5,
  columns: [
    { name: "day", type: "number", values: Float64Array.of(3, 1, 2, 1, 2) },
    { name: "model", type: "string", values: ["a", "a", "a", "b", "b"] },
    {
      name: "pass",
      type: "number",
      values: Float64Array.of(0.9, 0.5, 0, 0.2, 0.4),
      nulls: Uint8Array.of(1, 1, 0, 1, 1),
    },
    { name: "ok", type: "boolean", values: [true, true, false, false, true] },
  ],
};
const shape = (name, attrs) => componentShape({ name, attrs: { source: "runs", ...attrs } }, set);

test("Text selects the first or last nonblank string after filtering and sorting", () => {
  const data = {
    numRows: 5,
    columns: [
      ...set.columns,
      {
        name: "label",
        type: "string",
        values: ["last", "first", "  ", "other", "ignored"],
        nulls: Uint8Array.of(1, 1, 1, 1, 0),
      },
    ],
  };
  const read = (attrs) =>
    componentShape({ name: "Text", attrs: { column: "label", by: "day", ...attrs } }, data).text;
  assert.equal(read({ where: "model=a" }), "last");
  assert.equal(read({ where: "model=a", agg: "first" }), "first");
  assert.equal(read({ where: "model=b" }), "other");
  assert.throws(() => read({ column: "day" }), /isn't text/);
  assert.throws(() => read({ where: "model=z" }), /No label/);
});

test("Text follows string channels and treats markup as plain text", () => {
  const stateDoc$ = new BehaviorSubject(undefined);
  const seen = [];
  const sub = componentView$({ name: "Text", attrs: { channel: "team" } }, null, {
    stateDoc$,
  }).subscribe((view) => seen.push(view.shape?.text ?? view.state));
  for (const value of [" <b>Team</b>\n **A** ", 4, "   ", "North"])
    stateDoc$.next({ values: { "channel/team/1": JSON.stringify(value) } });
  sub.unsubscribe();
  assert.deepEqual(seen, [
    "waiting",
    "unavailable",
    "<b>Team</b> **A**",
    "unavailable",
    "unavailable",
    "North",
  ]);
});

test("a sparkline filters, orders and leaves a gap for a missing value", () => {
  assert.deepEqual(shape("Sparkline", { column: "pass", where: "model=a", by: "day" }).points, [
    0.5,
    null,
    0.9,
  ]);
});

test("a stat aggregates present values, and a boolean mean is a rate", () => {
  assert.equal(shape("Stat", { column: "pass", agg: "mean" }).text, "0.5");
  assert.equal(shape("Stat", { column: "pass", agg: "median", where: "model=b" }).text, "0.3");
  assert.equal(shape("Stat", { column: "ok", agg: "mean", format: "percent" }).text, "60%");
  assert.equal(shape("Stat", { column: "pass", agg: "count" }).text, "4");
  assert.equal(shape("Stat", { column: "pass" }).text, "0.4");
});

test("small figures stay distinct, and dollars read as dollars", () => {
  assert.equal(formatStat(0.0138), "0.0138");
  assert.equal(formatStat(0.0131), "0.0131");
  assert.equal(formatStat(1234.567), "1,234.57");
  assert.equal(formatStat(0.014, "usd"), "$0.014");
  assert.equal(formatStat(0.2, "usd"), "$0.20");
  assert.equal(formatStat(-64, "usd"), "-$64.00");
});

test("a component says why it can't draw", () => {
  assert.throws(() => shape("Stat", { column: "cost" }), /no cost column/);
  assert.throws(() => shape("Stat", { column: "model" }), /isn't a number/);
  assert.throws(() => shape("Stat", { column: "pass", where: "model=z" }), /No pass where/);
  const dated = {
    numRows: 1,
    columns: [
      { name: "at", type: "date", values: Float64Array.of(0) },
      { name: "n", type: "number", values: Float64Array.of(1) },
    ],
  };
  const attrs = { source: "s", column: "n", where: "at=1970-01-01" };
  assert.throws(() => componentShape({ name: "Stat", attrs }, dated), /where can't match at/);
});

test("reducing a long line keeps its spike", () => {
  const values = Array.from({ length: 10_000 }, () => 1);
  values[4321] = 99;
  const steps = reduceSteps(values, "line");
  assert.ok(steps.length <= MAX_STEPS);
  assert.ok(steps.includes(99));
});

test("bars draw every value up to the limit, then keep each group's extreme", () => {
  const days = Array.from({ length: 91 }, () => 40);
  days[60] = -64;
  days[62] = 483;
  assert.deepEqual(reduceSteps(days, "bar"), days);
  const year = [...days, ...days, ...days, ...days];
  const bars = reduceSteps(year, "bar");
  assert.equal(bars.length, MAX_STEPS);
  assert.ok(bars.includes(483));
  assert.ok(bars.includes(-64) || bars.filter((bar) => bar === 483).length === 4);
});

const settle = () => new Promise((resolve) => setTimeout(resolve, 5));

test("a component with an attribute this build can't read draws no value", async () => {
  const seen = [];
  const sources = {
    versions: () => assert.fail("never read"),
  };
  for (const component of [
    { name: "Stat", attrs: { source: "runs", column: "pass", until: "limit" } },
    { name: "Gauge", attrs: { source: "runs" } },
  ])
    componentView$(component, sources).subscribe((view) => seen.push(view.state));
  assert.deepEqual(seen, ["unavailable", "unavailable"]);
});

test("a component over a derived source with a problem says what it is", async () => {
  const seen = [];
  const version = { asset_id: "one", media_type: "text/csv", revision: "1" };
  const refuse = (error) => ({
    versions: () => new BehaviorSubject({ daily: version }),
    sharedResolver: () => ({ load: () => Promise.reject(error) }),
  });
  const component = { name: "Stat", attrs: { source: "daily", column: "pass" } };
  for (const error of [
    new SourceUnavailable("There is no pass column.", version, "problem"),
    new SourceUnavailable("internal detail", version),
  ])
    componentView$(component, refuse(error), { decoder: async () => null }).subscribe((view) =>
      seen.push(view.message),
    );
  await settle();
  assert.deepEqual(seen.filter(Boolean), ["There is no pass column.", "Couldn't read daily."]);
});

test("a component follows its source and keeps its drawing until the next one is ready", async () => {
  const version = (asset_id) => ({ runs: { asset_id, media_type: "text/csv", revision: "1" } });
  const versions = new BehaviorSubject(version("one"));
  const aborted = [];
  let release;
  const sources = {
    versions: () => versions,
    sharedResolver: () => ({
      load: ({ asset_id }, { signal }) => {
        signal.addEventListener("abort", () => aborted.push(asset_id));
        if (asset_id === "slow") return new Promise(() => {});
        if (asset_id === "two") return new Promise((resolve) => (release = resolve));
        return Promise.resolve({ table: set });
      },
    }),
  };
  const seen = [];
  const subscription = componentView$(
    { name: "Stat", attrs: { source: "runs", column: "pass" } },
    sources,
    { decoder: async () => () => {} },
  ).subscribe((view) => seen.push(view.shape?.text ?? view.message ?? view.state));
  await settle();
  assert.deepEqual(seen, ["waiting", "0.4"]);
  versions.next(version("slow"));
  await settle();
  versions.next(version("two"));
  await settle();
  assert.deepEqual(seen, ["waiting", "0.4"]);
  assert.ok(aborted.includes("slow"));
  release({
    table: { numRows: 1, columns: [{ name: "pass", type: "number", values: Float64Array.of(7) }] },
  });
  await settle();
  versions.next({ runs: null });
  await settle();
  assert.deepEqual(seen, ["waiting", "0.4", "7", "This Page has no runs source."]);
  subscription.unsubscribe();
});

test("a column that can't be ordered is refused, and rows without a place are left out", () => {
  const set = {
    numRows: 3,
    columns: [
      { name: "n", type: "number", values: Float64Array.of(1, 2, 3) },
      { name: "at", type: "number", values: Float64Array.of(2, NaN, 1) },
      { name: "meta", type: "other", values: [{}, {}, {}] },
    ],
  };
  assert.deepEqual(componentRows(set, { by: "at" }), [2, 0]);
  assert.throws(() => componentRows(set, { by: "meta" }), /by can't order meta/);
});

test("a channel component without stateDoc$ reports unavailable immediately", () => {
  const seen = [];
  const sub = componentView$({ name: "Text", attrs: { channel: "team" } }, null).subscribe((view) =>
    seen.push(view),
  );
  sub.unsubscribe();
  assert.deepEqual(seen, [
    { state: "unavailable", message: "This preview can't read shared state." },
  ]);
});

test("drawComponent toggles role and aria-label across waiting, drawn and unavailable states", () => {
  const attrs = new Map();
  const dom = {
    dataset: {},
    textContent: "",
    title: "",
    replaceChildren() {
      this.textContent = "";
    },
    setAttribute(name, value) {
      attrs.set(name, value);
    },
    removeAttribute(name) {
      attrs.delete(name);
      if (name === "title") this.title = "";
    },
  };
  const text = { name: "Text", attrs: { channel: "team" } };
  drawComponent(dom, text, { state: "waiting" });
  assert.equal(attrs.get("role"), "img");
  assert.equal(attrs.get("aria-label"), "Text loading");
  drawComponent(dom, text, {
    state: "drawn",
    shape: { kind: "text", text: "North", label: "North" },
  });
  assert.equal(attrs.has("role"), false);
  assert.equal(attrs.has("aria-label"), false);
  assert.equal(dom.title, "");
  assert.equal(dom.textContent, "North");
  drawComponent(dom, text, { state: "unavailable", message: "No text for channel team." });
  assert.equal(attrs.get("role"), "img");
  assert.equal(attrs.get("aria-label"), "No text for channel team.");
  assert.equal(dom.title, "No text for channel team.");
  assert.equal(dom.textContent, "–");
});

test("an integer too large to hold exactly is written rounded", () => {
  const set = {
    numRows: 1,
    columns: [{ name: "id", type: "bigint", values: BigInt64Array.of(9007199254740993n) }],
  };
  const stat = (attrs) =>
    componentShape({ name: "Stat", attrs: { source: "s", column: "id", ...attrs } }, set).text;
  assert.equal(stat({}), "9007.2T");
  assert.equal(stat({ where: "id=9007199254740993", agg: "count" }), "1");
  assert.equal(formatStat(Number.MAX_SAFE_INTEGER), "9,007,199,254,740,991");
});

test("inline channel components follow a viewer's tab-local overlay and snap back on reset", () => {
  const hostDoc$ = new BehaviorSubject({
    seq: 1,
    values: { [channelStateKey("region")]: JSON.stringify("North") },
  });
  const local = createLocalViewState(hostDoc$);
  const viewMeta = {
    view_id: "controls",
    revision: "1",
    state: { region: "All" },
    persistence: {
      region: { scope: "channel", name: "region", type: "string", mode: "read-write" },
    },
    state_since: {},
  };
  const seen = [];
  const sub = componentView$({ name: "Text", attrs: { channel: "region" } }, null, {
    stateDoc$: local.doc$,
  }).subscribe((view) => seen.push(view.shape?.text ?? view.state));

  patchLocalView(local, viewMeta, { region: "South" });
  hostDoc$.next({ seq: 2, values: { [channelStateKey("region")]: JSON.stringify("West") } });
  assert.equal(seen.at(-1), "South");
  clearLocalView(local, viewMeta);
  sub.unsubscribe();

  assert.deepEqual(seen, ["waiting", "North", "South", "West"]);
});

test("User and Agent mention components draw neutrally without context and scope resolution strictly per Page", async () => {
  const userComp = { name: "User", attrs: { id: "user:kilo:ada" } };
  const agentComp = { name: "Agent", attrs: { slug: "laptop", owner: "user:kilo:ada" } };

  // Without a MentionContext (cards, render-page), mentions draw immediately as neutral `drawn` chits.
  const neutralUser = [];
  componentView$(userComp, null).subscribe((v) => neutralUser.push(v));
  assert.equal(neutralUser.length, 1);
  assert.equal(neutralUser[0].state, "drawn");
  assert.equal(neutralUser[0].shape.text, "@user");
  assert.equal(neutralUser[0].shape.self, false);
  assert.equal(neutralUser[0].shape.resolved, false);

  const neutralAgent = [];
  componentView$(agentComp, null).subscribe((v) => neutralAgent.push(v));
  assert.equal(neutralAgent[0].state, "drawn");
  assert.equal(neutralAgent[0].shape.text, "@laptop");

  // With a per-Page ProfileClient context: Page A resolves Ada and Laptop Bot,
  // while Page B does NOT inherit Page A's cached profile.
  const client = new ProfileClient({ indexedDB: null });
  const adaKey = "a".repeat(32);
  const laptopKey = agentPictureKey("user:kilo:ada", "laptop");
  await client.fetchPageProfiles("page-a", {
    fetchFn: async () =>
      new Response(
        JSON.stringify({
          subjects: { "user:user:kilo:ada": adaKey },
          profiles: {
            [adaKey]: {
              displayName: "Ada Lovelace",
              imageUrl: "https://avatars.example/ada.png",
              version: 1,
            },
          },
          agentProfiles: {
            [laptopKey]: {
              displayName: "Laptop Bot",
              icon: "bot",
              avatarUrl: "/api/agent-avatars/av_AbCdEfGhIjKlMnOpQrStUv",
            },
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
  });

  const ctxA = createPageMentionContext(() => "page-a", {
    client,
    viewerPrincipal: () => "user:kilo:ada",
    inComment: true,
  });
  const ctxB = createPageMentionContext(() => "page-b", {
    client,
    viewerPrincipal: () => "user:kilo:ada",
    inComment: false,
  });

  const viewsA = [];
  const subA = componentView$(userComp, null, { mentions: ctxA }).subscribe((v) => viewsA.push(v));
  assert.equal(viewsA.at(-1).shape.text, "Ada Lovelace");
  assert.equal(viewsA.at(-1).shape.self, true);
  assert.equal(viewsA.at(-1).shape.resolved, true);
  subA.unsubscribe();

  const agentViewsA = [];
  const subAgentA = componentView$(agentComp, null, { mentions: ctxA }).subscribe((v) =>
    agentViewsA.push(v),
  );
  assert.equal(agentViewsA.at(-1).shape.text, "Laptop Bot");
  assert.equal(agentViewsA.at(-1).shape.imageUrl, "/api/agent-avatars/av_AbCdEfGhIjKlMnOpQrStUv");
  subAgentA.unsubscribe();

  // Page B has never authorized Ada, so even though Ada is in `client.profiles`, Page B stays unresolved.
  const viewsB = [];
  const subB = componentView$(userComp, null, { mentions: ctxB }).subscribe((v) => viewsB.push(v));
  assert.equal(viewsB.at(-1).shape.text, "@user");
  assert.equal(viewsB.at(-1).shape.resolved, false);
  assert.equal(viewsB.at(-1).shape.self, false);
  subB.unsubscribe();

  // After a replacement fetch on Page A drops Ada (member removed), Page A immediately reverts to @user.
  const viewsRemoval = [];
  const subRemoval = componentView$(userComp, null, { mentions: ctxA }).subscribe((v) =>
    viewsRemoval.push(v),
  );
  assert.equal(viewsRemoval.at(-1).shape.text, "Ada Lovelace");
  await client.fetchPageProfiles("page-a", {
    fetchFn: async () =>
      new Response(JSON.stringify({ subjects: {}, profiles: {} }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
  });
  assert.equal(viewsRemoval.at(-1).shape.text, "@user");
  assert.equal(viewsRemoval.at(-1).shape.resolved, false);
  subRemoval.unsubscribe();
});

test("Sparkline channel draws numeric arrays, skips redraw on unrelated channel edits, and renders a zero baseline", async () => {
  const hostDoc$ = new BehaviorSubject({
    seq: 1,
    values: {
      [channelStateKey("runway.curve")]: JSON.stringify([200, 100, null, -50, 80]),
      [channelStateKey("other")]: JSON.stringify("a"),
    },
  });
  const seen = [];
  const sub = componentView$({ name: "Sparkline", attrs: { channel: "runway.curve" } }, null, {
    stateDoc$: hostDoc$,
  }).subscribe((view) => seen.push(view));

  // Unrelated channel change must NOT emit a duplicate sparkline draw.
  hostDoc$.next({
    seq: 2,
    values: {
      [channelStateKey("runway.curve")]: JSON.stringify([200, 100, null, -50, 80]),
      [channelStateKey("other")]: JSON.stringify("b"),
    },
  });
  assert.equal(seen.length, 2, "only waiting + initial drawn emission");
  assert.equal(seen[1].state, "drawn");
  assert.equal(seen[1].shape.kind, "sparkline");
  assert.deepEqual(seen[1].shape.points, [200, 100, null, -50, 80]);
  assert.match(seen[1].shape.label, /runway\.curve: 4 values, -50 to 200, latest 80/);

  // Non-numeric arrays or empty arrays become unavailable.
  hostDoc$.next({
    seq: 3,
    values: { [channelStateKey("runway.curve")]: JSON.stringify(["a", "b"]) },
  });
  assert.equal(seen.at(-1).state, "unavailable");
  sub.unsubscribe();

  // Verify drawComponent renders a dashed zero baseline only when a line series crosses zero.
  const prevDoc = globalThis.document;
  const { JSDOM } = await import("jsdom");
  const { window } = new JSDOM("<!doctype html><body></body>");
  globalThis.document = window.document;
  try {
    const dom = window.document.createElement("span");
    const comp = { name: "Sparkline", attrs: { channel: "runway.curve" } };
    drawComponent(dom, comp, {
      state: "drawn",
      shape: { kind: "sparkline", type: "line", points: [200, -50, 80], label: "crosses" },
    });
    const zeroLine = dom.querySelector("svg line");
    assert.ok(zeroLine, "series crossing zero renders a dashed baseline");
    assert.equal(zeroLine.getAttribute("stroke-dasharray"), "2 2");

    drawComponent(dom, comp, {
      state: "drawn",
      shape: { kind: "sparkline", type: "line", points: [10, 20, 30], label: "positive" },
    });
    assert.equal(dom.querySelector("svg line"), null, "all-positive series omits zero baseline");
  } finally {
    globalThis.document = prevDoc;
  }
});

test("drawComponent applies shadcn Badge classes, authored color precedence, and resets cleanly on unavailable", async () => {
  const prevDoc = globalThis.document;
  const { JSDOM } = await import("jsdom");
  const { window } = new JSDOM("<!doctype html><body></body>");
  globalThis.document = window.document;
  try {
    const dom = window.document.createElement("span");
    const channelBadge = { name: "Badge", attrs: { channel: "runway.status" } };
    drawComponent(dom, channelBadge, {
      state: "drawn",
      shape: {
        kind: "badge",
        text: "Runs out in mo 11",
        label: "Runs out in mo 11",
        color: "destructive",
      },
    });
    assert.equal(dom.dataset.slot, "badge");
    assert.equal(dom.dataset.tone, "destructive");
    assert.equal(dom.title, "Runs out in mo 11");
    assert.equal(dom.textContent, "Runs out in mo 11");
    assert.match(dom.className, /\brounded-full\b/);

    // Explicit authored color attr takes precedence over channel color.
    const pinnedBadge = { name: "Badge", attrs: { channel: "runway.status", color: "info" } };
    drawComponent(dom, pinnedBadge, {
      state: "drawn",
      shape: {
        kind: "badge",
        text: "Runs out in mo 11",
        label: "Runs out in mo 11",
        color: "destructive",
      },
    });
    assert.equal(dom.dataset.tone, "info");

    // Transitioning to unavailable clears badge slot/tone/classes and draws a dash.
    drawComponent(dom, channelBadge, { state: "unavailable", message: "No badge text." });
    assert.equal(dom.dataset.slot, undefined);
    assert.equal(dom.dataset.tone, undefined);
    assert.equal(dom.className, "pages-component-figure");
    assert.equal(dom.textContent, "–");
  } finally {
    globalThis.document = prevDoc;
  }
});

test("Badge draws static text, string/object channels, and source columns cleanly", () => {
  // Static badge draws immediately without a source or state stream.
  const staticSeen = [];
  componentView$({ name: "Badge", attrs: { text: "Beta", color: "info" } }, null).subscribe((v) =>
    staticSeen.push(v),
  );
  assert.deepEqual(staticSeen, [
    { state: "drawn", shape: { kind: "badge", text: "Beta", label: "Beta" } },
  ]);

  // Channel badge handles both plain strings and `{ text, color }` objects, deduplicating unrelated writes.
  const hostDoc$ = new BehaviorSubject({
    seq: 1,
    values: {
      [channelStateKey("runway.status")]: JSON.stringify({
        text: "Runs out in mo 7",
        color: "destructive",
      }),
    },
  });
  const chSeen = [];
  const sub = componentView$({ name: "Badge", attrs: { channel: "runway.status" } }, null, {
    stateDoc$: hostDoc$,
  }).subscribe((v) => chSeen.push(v));
  assert.deepEqual(chSeen.at(-1), {
    state: "drawn",
    shape: {
      kind: "badge",
      text: "Runs out in mo 7",
      label: "Runs out in mo 7",
      color: "destructive",
    },
  });

  // Unrelated channel write does not emit again.
  hostDoc$.next({
    seq: 2,
    values: {
      [channelStateKey("runway.status")]: JSON.stringify({
        text: "Runs out in mo 7",
        color: "destructive",
      }),
      [channelStateKey("other")]: "1",
    },
  });
  assert.equal(chSeen.length, 2);

  // Plain string update clears dynamic color.
  hostDoc$.next({
    seq: 3,
    values: { [channelStateKey("runway.status")]: JSON.stringify("Healthy") },
  });
  assert.deepEqual(chSeen.at(-1), {
    state: "drawn",
    shape: { kind: "badge", text: "Healthy", label: "Healthy" },
  });

  // Source-backed badge reads the string column like Text.
  const shape = componentShape(
    { name: "Badge", attrs: { source: "runs", column: "model", agg: "last" } },
    {
      numRows: 2,
      columns: [{ name: "model", type: "string", values: ["Alpha", "Sol"] }],
    },
  );
  assert.deepEqual(shape, { kind: "badge", text: "Sol", label: "Sol" });
  sub.unsubscribe();
});
