// The library's body-search machine over every state and event.
import assert from "node:assert/strict";
import test from "node:test";
import { runTable } from "../shared/machine-test.mjs";
import {
  BODY_SEARCH_REJECT as NO,
  bodySearchMachine,
  bodySearchStart,
} from "./body-search-machine.mjs";

const heron = { query: "heron", projectId: null, access: null };
const heronInProject = {
  query: "heron",
  projectId: "prj_2b160b47-6df1-4983-81eb-489ca5a26812",
  access: null,
};
const heronOwned = { query: "heron", projectId: null, access: "owned" };
const egret = { query: "egret", projectId: null, access: null };
const ANSWER = {
  results: [
    {
      page_id: "1a160b47-6df1-4983-81eb-000000000001",
      title: "Field notes",
      source: "owned",
      content_updated_at: null,
      sections: [
        { anchor: "birds", trail: ["Birds"], snippet: { text: "A heron", marks: [[2, 7]] } },
      ],
    },
  ],
  partial: false,
  pending: 0,
};
const OTHER = { results: [], partial: true, pending: 2 };

const off = (available = false) => ({ name: "off", available });
const want = (key, request) => ({ key, request });
const checking = (key, request, wanted = want(key, request)) => ({
  name: "checking",
  key,
  request,
  wanted,
});
const searching = (key, request, answer = null) => ({ name: "searching", key, request, answer });
const shown = (request, answer = ANSWER) => ({ name: "shown", request, answer });
const idle = (request, available = false) => ({ name: "idle", request, available });
const UNAVAILABLE = { name: "unavailable" };

const query = (key, request) => ({ type: "query", key, request });
const answered = (key, answer = ANSWER) => ({ type: "answered", key, answer });
const settled = (type, key) => ({ type, key });
const CLEAR = { type: "clear" };
const reset = (available = null) => ({ type: "reset", available });

const fetch = (key, request) => ({ type: "fetch", key, request });
const cancel = (key) => ({ type: "cancel", key });
const remember = (available) => ({ type: "remember", available });
const ok = (state, ...effects) => ({ state, effects });
const no = (state, reason) => ({ state, effects: [], rejected: reason });
const row = (label, state, event, expect, extra = {}) => ({
  label,
  state,
  event,
  expect,
  ...extra,
});

const ROWS = [
  row(
    "a first query asks alone while availability is unknown",
    off(),
    query("k1", heron),
    ok(checking("k1", heron), fetch("k1", heron)),
    { case: "unknown" },
  ),
  row(
    "a query in a tab where search has answered",
    off(true),
    query("k1", heron),
    ok(searching("k1", heron), fetch("k1", heron)),
    { case: "known" },
  ),
  row("nothing in flight to answer", off(), answered("k1"), no(off(), NO.noRequest)),
  row("nothing in flight to refuse", off(), settled("outOfScope", "k1"), no(off(), NO.noRequest)),
  row(
    "nothing in flight to be unavailable",
    off(),
    settled("unavailable", "k1"),
    no(off(), NO.noRequest),
  ),
  row("nothing in flight to fail", off(), settled("failed", "k1"), no(off(), NO.noRequest)),
  row("nothing to clear", off(), CLEAR, no(off(), NO.off)),
  row("another account starts from its own memory", off(true), reset(null), ok(off())),

  // The first request is never aborted by a newer query.
  row(
    "a newer query waits for the first answer",
    checking("k1", heron),
    query("k2", egret),
    ok(checking("k1", heron, want("k2", egret))),
    { case: "new" },
  ),
  row(
    "back to the request in flight: its answer is the one to show",
    checking("k1", heron, want("k2", egret)),
    query("k3", heron),
    ok(checking("k1", heron)),
    { case: "inFlight" },
  ),
  row(
    "the waiting request is not queued twice",
    checking("k1", heron, want("k2", egret)),
    query("k3", egret),
    no(checking("k1", heron, want("k2", egret)), NO.asking),
    { case: "same" },
  ),
  row(
    "the first answer shows and the tab remembers search answers",
    checking("k1", heron),
    answered("k1"),
    ok(shown(heron), remember(true)),
    { case: "current" },
  ),
  row(
    "an answer after the box was cleared shows nothing but is remembered",
    checking("k1", heron, null),
    answered("k1"),
    ok(off(true), remember(true)),
    { case: "cleared" },
  ),
  row(
    "search exists: the waiting query is asked and the old answer is not shown",
    checking("k1", heron, want("k2", egret)),
    answered("k1"),
    ok(searching("k2", egret), remember(true), fetch("k2", egret)),
    { case: "newer" },
  ),
  row(
    "a superseded answer is ignored",
    checking("k2", egret),
    answered("k1", OTHER),
    no(checking("k2", egret), NO.superseded),
    { case: "superseded" },
  ),
  row(
    "a refused Project shows nothing and availability stays unknown",
    checking("k1", heronInProject),
    settled("outOfScope", "k1"),
    ok(idle(heronInProject)),
    { case: "current" },
  ),
  row(
    "a refused Project after the box was cleared",
    checking("k1", heronInProject, null),
    settled("outOfScope", "k1"),
    ok(off()),
    { case: "cleared" },
  ),
  row(
    "a refused Project, then the waiting query is asked, alone",
    checking("k1", heronInProject, want("k2", heron)),
    settled("outOfScope", "k1"),
    ok(checking("k2", heron), fetch("k2", heron)),
    { case: "newer" },
  ),
  row(
    "a superseded scope refusal is ignored",
    checking("k2", egret),
    settled("outOfScope", "k1"),
    no(checking("k2", egret), NO.superseded),
    { case: "superseded" },
  ),
  row("a failure shows nothing", checking("k1", heron), settled("failed", "k1"), ok(idle(heron)), {
    case: "current",
  }),
  row(
    "a failure after the box was cleared",
    checking("k1", heron, null),
    settled("failed", "k1"),
    ok(off()),
    { case: "cleared" },
  ),
  row(
    "a failure is not unavailability: the waiting query is asked, alone",
    checking("k1", heron, want("k2", egret)),
    settled("failed", "k1"),
    ok(checking("k2", egret), fetch("k2", egret)),
    { case: "newer" },
  ),
  row(
    "a superseded failure is ignored",
    checking("k2", egret),
    settled("failed", "k1"),
    no(checking("k2", egret), NO.superseded),
    { case: "superseded" },
  ),
  row(
    "no body search here: the waiting query is never sent",
    checking("k1", heron, want("k2", egret)),
    settled("unavailable", "k1"),
    ok(UNAVAILABLE, remember(false)),
    { case: "current" },
  ),
  row(
    "a superseded unavailable answer is ignored",
    checking("k2", egret),
    settled("unavailable", "k1"),
    no(checking("k2", egret), NO.superseded),
    { case: "superseded" },
  ),
  row(
    "clearing keeps the first request in flight",
    checking("k1", heron, want("k2", egret)),
    CLEAR,
    ok(checking("k1", heron, null)),
    { case: "wanted" },
  ),
  row(
    "already cleared",
    checking("k1", heron, null),
    CLEAR,
    no(checking("k1", heron, null), NO.off),
    { case: "cleared" },
  ),
  row(
    "another account abandons the first request",
    checking("k1", heron),
    reset(true),
    ok(off(true), cancel("k1")),
  ),

  row(
    "a newer query cancels the one in flight and keeps the shown answer",
    searching("k1", heron, ANSWER),
    query("k2", egret),
    ok(searching("k2", egret, ANSWER), cancel("k1"), fetch("k2", egret)),
    { case: "new" },
  ),
  row(
    "another tab is a new request",
    searching("k1", heron),
    query("k2", heronOwned),
    ok(searching("k2", heronOwned), cancel("k1"), fetch("k2", heronOwned)),
    { case: "new" },
  ),
  row(
    "another Project is a new request",
    searching("k1", heron),
    query("k2", heronInProject),
    ok(searching("k2", heronInProject), cancel("k1"), fetch("k2", heronInProject)),
    { case: "new" },
  ),
  row(
    "the request in flight is not asked twice",
    searching("k1", heron),
    query("k2", heron),
    no(searching("k1", heron), NO.asking),
    { case: "same" },
  ),
  row(
    "an answer replaces the stale one",
    searching("k2", egret, OTHER),
    answered("k2"),
    ok(shown(egret)),
    { case: "current" },
  ),
  row(
    "a superseded answer is ignored",
    searching("k2", egret, ANSWER),
    answered("k1", OTHER),
    no(searching("k2", egret, ANSWER), NO.superseded),
    { case: "superseded" },
  ),
  row(
    "a Project the caller does not own shows nothing",
    searching("k1", heronInProject, ANSWER),
    settled("outOfScope", "k1"),
    ok(idle(heronInProject, true)),
    { case: "current" },
  ),
  row(
    "a superseded scope refusal is ignored",
    searching("k2", egret),
    settled("outOfScope", "k1"),
    no(searching("k2", egret), NO.superseded),
    { case: "superseded" },
  ),
  row(
    "no body search here: the tab remembers and stops asking",
    searching("k1", heron),
    settled("unavailable", "k1"),
    ok(UNAVAILABLE, remember(false)),
    { case: "current" },
  ),
  row(
    "a superseded unavailable answer is ignored",
    searching("k2", egret),
    settled("unavailable", "k1"),
    no(searching("k2", egret), NO.superseded),
    { case: "superseded" },
  ),
  row(
    "a failure shows nothing",
    searching("k1", heron, ANSWER),
    settled("failed", "k1"),
    ok(idle(heron, true)),
    { case: "current" },
  ),
  row(
    "a superseded failure is ignored",
    searching("k2", egret),
    settled("failed", "k1"),
    no(searching("k2", egret), NO.superseded),
    { case: "superseded" },
  ),
  row(
    "clearing cancels the request in flight",
    searching("k1", heron, ANSWER),
    CLEAR,
    ok(off(true), cancel("k1")),
  ),
  row(
    "another account cancels the request and drops the answer",
    searching("k1", heron, ANSWER),
    reset(null),
    ok(off(), cancel("k1")),
  ),

  row(
    "a new query keeps the answer on screen while it runs",
    shown(heron),
    query("k2", egret),
    ok(searching("k2", egret, ANSWER), fetch("k2", egret)),
    { case: "new" },
  ),
  row(
    "the shown request is not asked again",
    shown(heron),
    query("k2", heron),
    no(shown(heron), NO.shown),
    { case: "same" },
  ),
  row("no request to answer", shown(heron), answered("k1"), no(shown(heron), NO.noRequest)),
  row(
    "no request to refuse",
    shown(heron),
    settled("outOfScope", "k1"),
    no(shown(heron), NO.noRequest),
  ),
  row(
    "no request to be unavailable",
    shown(heron),
    settled("unavailable", "k1"),
    no(shown(heron), NO.noRequest),
  ),
  row("no request to fail", shown(heron), settled("failed", "k1"), no(shown(heron), NO.noRequest)),
  row("clearing takes the section away", shown(heron), CLEAR, ok(off(true))),
  row("another account drops the answer", shown(heron), reset(null), ok(off())),

  row(
    "a later query tries again",
    idle(heron, true),
    query("k2", heron),
    ok(searching("k2", heron), fetch("k2", heron)),
    { case: "known" },
  ),
  row(
    "a later query in a tab that still doesn't know asks alone",
    idle(heron),
    query("k2", heron),
    ok(checking("k2", heron), fetch("k2", heron)),
    { case: "unknown" },
  ),
  row("no request to answer", idle(heron), answered("k1"), no(idle(heron), NO.noRequest)),
  row(
    "no request to refuse",
    idle(heron),
    settled("outOfScope", "k1"),
    no(idle(heron), NO.noRequest),
  ),
  row(
    "no request to be unavailable",
    idle(heron),
    settled("unavailable", "k1"),
    no(idle(heron), NO.noRequest),
  ),
  row("no request to fail", idle(heron), settled("failed", "k1"), no(idle(heron), NO.noRequest)),
  row("clearing", idle(heron, true), CLEAR, ok(off(true))),
  row("another account the tab knows has none", idle(heron, true), reset(false), ok(UNAVAILABLE)),

  row("never asked again", UNAVAILABLE, query("k1", heron), no(UNAVAILABLE, NO.unavailable)),
  row("no answer to take", UNAVAILABLE, answered("k1"), no(UNAVAILABLE, NO.unavailable)),
  row(
    "no refusal to take",
    UNAVAILABLE,
    settled("outOfScope", "k1"),
    no(UNAVAILABLE, NO.unavailable),
  ),
  row(
    "already unavailable",
    UNAVAILABLE,
    settled("unavailable", "k1"),
    no(UNAVAILABLE, NO.unavailable),
  ),
  row("no failure to take", UNAVAILABLE, settled("failed", "k1"), no(UNAVAILABLE, NO.unavailable)),
  row("nothing to clear", UNAVAILABLE, CLEAR, no(UNAVAILABLE, NO.unavailable)),
  row("another account learns for itself", UNAVAILABLE, reset(null), ok(off())),
];

test("the body-search table covers every state × event", async () => {
  assert.deepEqual(await runTable(bodySearchMachine, ROWS), {
    rows: 65,
    pairs: 42,
    unreachable: 0,
    cases: 35,
  });
});

test("a tab starts from what it remembers about search_pages", () => {
  assert.deepEqual(bodySearchStart(), off());
  assert.deepEqual(bodySearchStart(null), off());
  assert.deepEqual(bodySearchStart(true), off(true));
  assert.deepEqual(bodySearchStart(false), UNAVAILABLE);
  assert.deepEqual(bodySearchMachine.initial, off());
});

test("the machine refuses malformed requests and answers", () => {
  assert.throws(() =>
    bodySearchMachine.step(off(), query("k1", { query: "", projectId: null, access: null })),
  );
  assert.throws(() => bodySearchMachine.step(off(), query("k1", { query: "heron" })));
  assert.throws(() => bodySearchMachine.step(off(), query("k1", { ...heron, access: "everyone" })));
  assert.throws(() =>
    bodySearchMachine.step(
      searching("k1", heron),
      answered("k1", { ...ANSWER, results: [{ ...ANSWER.results[0], sections: [] }] }),
    ),
  );
  assert.throws(() =>
    bodySearchMachine.step(searching("k1", heron), answered("k1", { ...ANSWER, pending: -1 })),
  );
});
