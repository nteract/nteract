// The library's body-search machine over every state and event.
import assert from "node:assert/strict";
import test from "node:test";
import { runTable } from "../shared/machine-test.mjs";
import {
  BODY_SEARCH_REJECT as NO,
  bodySearchMachine,
  bodySearchStart,
} from "./body-search-machine.mjs";

const heron = { query: "heron", projectId: null };
const heronInProject = { query: "heron", projectId: "prj_2b160b47-6df1-4983-81eb-489ca5a26812" };
const egret = { query: "egret", projectId: null };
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
const searching = (key, request, answer = null, available = false) => ({
  name: "searching",
  key,
  request,
  answer,
  available,
});
const shown = (request, answer = ANSWER) => ({ name: "shown", request, answer });
const idle = (request, available = false) => ({ name: "idle", request, available });
const UNAVAILABLE = { name: "unavailable" };

const query = (key, request) => ({ type: "query", key, request });
const answered = (key, answer = ANSWER) => ({ type: "answered", key, answer });
const settled = (type, key) => ({ type, key });
const CLEAR = { type: "clear" };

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
  row("a query asks", off(), query("k1", heron), ok(searching("k1", heron), fetch("k1", heron))),
  row(
    "a query in a tab that has had an answer",
    off(true),
    query("k1", heron),
    ok(searching("k1", heron, null, true), fetch("k1", heron)),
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

  row(
    "a newer query cancels the one in flight and keeps the shown answer",
    searching("k1", heron, ANSWER, true),
    query("k2", egret),
    ok(searching("k2", egret, ANSWER, true), cancel("k1"), fetch("k2", egret)),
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
    "the first answer shows and the tab remembers search answers",
    searching("k1", heron),
    answered("k1"),
    ok(shown(heron), remember(true)),
    { case: "current" },
  ),
  row(
    "an answer replaces the stale one",
    searching("k2", egret, OTHER, true),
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
    searching("k1", heronInProject, ANSWER, true),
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
    searching("k1", heron, ANSWER, true),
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
    searching("k1", heron, ANSWER, true),
    CLEAR,
    ok(off(true), cancel("k1")),
  ),

  row(
    "a new query keeps the answer on screen while it runs",
    shown(heron),
    query("k2", egret),
    ok(searching("k2", egret, ANSWER, true), fetch("k2", egret)),
    { case: "new" },
  ),
  row(
    "the shown request is not asked again",
    shown(heron),
    query("k2", heron),
    no(shown(heron), NO.shown),
    {
      case: "same",
    },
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

  row(
    "a later query tries again",
    idle(heron),
    query("k2", heron),
    ok(searching("k2", heron), fetch("k2", heron)),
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
];

test("the body-search table covers every state × event", async () => {
  assert.deepEqual(await runTable(bodySearchMachine, ROWS), {
    rows: 39,
    pairs: 30,
    unreachable: 0,
    cases: 12,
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
  assert.throws(() => bodySearchMachine.step(off(), query("k1", { query: "", projectId: null })));
  assert.throws(() => bodySearchMachine.step(off(), query("k1", { query: "heron" })));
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
