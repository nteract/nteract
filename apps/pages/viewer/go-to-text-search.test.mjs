import assert from "node:assert/strict";
import test from "node:test";
import { VirtualTimeScheduler } from "rxjs";
import * as chunk from "./body-search-chunk.ts";
import { GO_TO_SEARCH_DELAY, GoToTextSearch } from "./go-to-text-search.ts";

const HERE = "32a5706d-9a23-40b3-846e-c63798eac825";
const THERE = "6f1c6c2e-4d59-4f0b-9a55-0c1d4c7c2a11";
const hit = (page_id, title) => ({
  page_id,
  title,
  source: "owned",
  sections: [{ heading: "Plan", snippet: { text: "the rollout plan", marks: [[4, 11]] } }],
});
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

function search({
  answer = { principal: "p", results: [hit(HERE, "Here"), hit(THERE, "There")] },
} = {}) {
  const scheduler = new VirtualTimeScheduler();
  const calls = [];
  const signals = [];
  const textSearch = new GoToTextSearch({
    call: async (operation, args, { signal } = {}) => {
      calls.push([operation, args.query]);
      signals.push(signal);
      return typeof answer === "function" ? answer(args) : answer;
    },
    principal: "p",
    memory: new Map(),
    load: () => chunk,
    scheduler,
  });
  // Run what is due up to `ms` from now.
  const advance = (ms) => {
    // The clock moves only as work runs, so give it work at the target time.
    scheduler.schedule(() => {}, ms);
    scheduler.maxFrames = scheduler.frame + ms;
    scheduler.flush();
  };
  return { textSearch, calls, signals, advance };
}

test("typing asks once, after the field rests", async () => {
  const { textSearch, calls, advance } = search();
  const disconnect = textSearch.connect();
  textSearch.typed("r");
  advance(GO_TO_SEARCH_DELAY - 1);
  textSearch.typed("ro");
  advance(GO_TO_SEARCH_DELAY - 1);
  textSearch.typed(" rollout ");
  advance(GO_TO_SEARCH_DELAY - 1);
  assert.deepEqual(calls, [], "nothing is asked while the text keeps changing");
  advance(1);
  await settle();
  assert.deepEqual(calls, [["search_pages", "rollout"]]);
  // The open Page's own matches are Go to's to list.
  assert.deepEqual(
    textSearch.view(HERE).results.map((result) => result.title),
    ["There"],
  );
  assert.equal(textSearch.view(HERE).stale, false);
  disconnect();
});

test("the same text again asks nothing", async () => {
  const { textSearch, calls, advance } = search();
  const disconnect = textSearch.connect();
  textSearch.typed("rollout");
  advance(GO_TO_SEARCH_DELAY);
  await settle();
  textSearch.typed("rollout ");
  advance(GO_TO_SEARCH_DELAY);
  await settle();
  assert.equal(calls.length, 1);
  disconnect();
});

test("clearing the field drops the waiting text and the results at once", async () => {
  const { textSearch, calls, advance } = search();
  const disconnect = textSearch.connect();
  textSearch.typed("rollout");
  advance(GO_TO_SEARCH_DELAY);
  await settle();
  assert.equal(textSearch.view().results.length, 2);
  textSearch.typed("plan");
  textSearch.typed("");
  assert.deepEqual(textSearch.view().results, []);
  advance(GO_TO_SEARCH_DELAY * 2);
  await settle();
  assert.equal(calls.length, 1, "the text typed before the clear is never asked");
  disconnect();
});

test("closing aborts the request in flight and keeps its answer out", async () => {
  let release;
  const { textSearch, signals, advance } = search({
    answer: () => new Promise((resolve) => (release = resolve)),
  });
  const disconnect = textSearch.connect();
  textSearch.typed("rollout");
  advance(GO_TO_SEARCH_DELAY);
  await settle();
  assert.equal(signals.length, 1);
  disconnect();
  assert.equal(signals[0].aborted, true);
  release({ principal: "p", results: [hit(THERE, "There")] });
  await settle();
  assert.deepEqual(textSearch.view().results, []);
  // Text typed after closing waits for nothing.
  textSearch.typed("later");
  advance(GO_TO_SEARCH_DELAY);
  await settle();
  assert.equal(signals.length, 1);
});

test("a deployment without body search shows nothing and is not asked again", async () => {
  const refusal = Object.assign(new Error("no search"), {
    status: 404,
    code: "search_unavailable",
  });
  const { textSearch, calls, advance } = search({
    answer: () => Promise.reject(refusal),
  });
  const disconnect = textSearch.connect();
  textSearch.typed("rollout");
  advance(GO_TO_SEARCH_DELAY);
  await settle();
  textSearch.typed("plan");
  advance(GO_TO_SEARCH_DELAY);
  await settle();
  assert.equal(calls.length, 1);
  assert.deepEqual(textSearch.view().results, []);
  disconnect();
});

test("no account, no request", async () => {
  const { textSearch, calls, advance } = search();
  textSearch.bind(null);
  const disconnect = textSearch.connect();
  textSearch.typed("rollout");
  advance(GO_TO_SEARCH_DELAY);
  await settle();
  assert.deepEqual(calls, []);
  textSearch.bind("p");
  await settle();
  assert.deepEqual(calls, [["search_pages", "rollout"]]);
  disconnect();
});
