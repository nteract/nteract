import assert from "node:assert/strict";
import { test } from "node:test";
import { EVENTS, emptyIntro, introBlocks, start, transition } from "./project-intro-machine.ts";
import { introRetryable, readProjectIntro } from "./project-intro.ts";

const TIDE = "prj_1b160b47-6df1-4983-81eb-489ca5a26812";
const CHOIR = "prj_2b160b47-6df1-4983-81eb-489ca5a26812";
const intro = {
  title: "Tide Tables",
  blocks: [{ id: "b1", content: [["p", {}, "Spring tides"]] }],
};
const run = (...events) => events.reduce((at, event) => transition(at.state, event), start());
const open = { type: "open", projectId: TIDE };
const loading = run(open).state;
const shown = run(open, { type: "loaded", request: 1, intro }).state;
const kept = run(open, { type: "loaded", request: 1, intro }, { type: "fold" }).state;
const failed = run(open, { type: "refused", request: 1, retry: true }).state;
const final = run(open, { type: "refused", request: 1, retry: false }).state;
// Each event as the state it is sent to would accept it.
const event = (type, state) =>
  ({
    open,
    loaded: { type, request: state.request, intro },
    refused: { type, request: state.request, retry: true },
  })[type] ?? { type };

// One row per state: the events that change it. Every other event must
// return the same state object and no effects.
const STATES = {
  folded: [start().state, ["open"]],
  "folded, keeping an intro": [kept, ["open", "leave"]],
  loading: [loading, ["fold", "leave", "loaded", "refused"]],
  open: [shown, ["fold", "leave"]],
  failed: [failed, ["fold", "leave", "retry"]],
  "failed for good": [final, ["fold", "leave"]],
};
for (const [name, [state, moving]] of Object.entries(STATES)) {
  for (const type of EVENTS) {
    const moves = moving.includes(type);
    test(`${name}: ${type} ${moves ? "moves on" : "changes nothing"}`, () => {
      const before = structuredClone(state);
      const next = transition(state, event(type, state));
      assert.deepEqual(state, before, "the transition doesn't mutate its input");
      if (moves) assert.notEqual(next.state, state);
      else {
        assert.equal(next.state, state);
        assert.deepEqual(next.effects, []);
      }
    });
  }
}

test("opening reads the Project, and its answer shows", () => {
  const first = run(open);
  assert.deepEqual(first.state, { name: "loading", request: 1, projectId: TIDE });
  assert.deepEqual(first.effects, [{ type: "load", projectId: TIDE, request: 1 }]);
  const next = transition(first.state, { type: "loaded", request: 1, intro });
  assert.deepEqual(next.state, { name: "open", request: 1, projectId: TIDE, intro });
  assert.deepEqual(next.effects, []);
});

test("folding drops a read in flight, and its late answer never shows", () => {
  const folded = transition(loading, { type: "fold" });
  assert.deepEqual(folded.state, { name: "folded", request: 1, kept: null });
  assert.deepEqual(folded.effects, [{ type: "cancel" }]);
  for (const late of [
    { type: "loaded", request: 1, intro },
    { type: "refused", request: 1, retry: true },
  ])
    assert.equal(transition(folded.state, late).state, folded.state);
  // Opened again, the first read's answer is still not the one awaited.
  const again = transition(folded.state, open);
  assert.deepEqual(again.effects, [{ type: "load", projectId: TIDE, request: 2 }]);
  assert.equal(transition(again.state, { type: "loaded", request: 1, intro }).state, again.state);
  assert.equal(transition(again.state, { type: "loaded", request: 2, intro }).state.name, "open");
});

test("a folded intro is kept, and opens again for its Project with no read", () => {
  assert.deepEqual(kept, { name: "folded", request: 1, kept: { projectId: TIDE, intro } });
  assert.deepEqual(transition(shown, { type: "fold" }).effects, []);
  const again = transition(kept, open);
  assert.deepEqual(again.state, { name: "open", request: 1, projectId: TIDE, intro });
  assert.deepEqual(again.effects, []);
  // Another Project reads its own, and the kept intro goes.
  const other = transition(kept, { type: "open", projectId: CHOIR });
  assert.deepEqual(other.state, { name: "loading", request: 2, projectId: CHOIR });
  assert.deepEqual(other.effects, [{ type: "load", projectId: CHOIR, request: 2 }]);
});

test("a failure is not kept: folding it cancels nothing and the next opening reads", () => {
  for (const state of [failed, final]) {
    const next = transition(state, { type: "fold" });
    assert.deepEqual(next.state, { name: "folded", request: 1, kept: null });
    assert.deepEqual(next.effects, []);
    assert.deepEqual(transition(next.state, open).effects, [
      { type: "load", projectId: TIDE, request: 2 },
    ]);
  }
});

test("leaving the Project keeps nothing, from every state", () => {
  for (const state of [kept, loading, shown, failed, final]) {
    const next = transition(state, { type: "leave" });
    assert.deepEqual(next.state, { name: "folded", request: 1, kept: null });
    assert.deepEqual(next.effects, state === loading ? [{ type: "cancel" }] : []);
    assert.equal(transition(next.state, { type: "loaded", request: 1, intro }).state, next.state);
  }
});

test("another Project starts over, and the first Project's answer never shows", () => {
  const other = { type: "open", projectId: CHOIR };
  const moved = transition(loading, other);
  assert.deepEqual(moved.state, { name: "loading", request: 2, projectId: CHOIR });
  assert.deepEqual(moved.effects, [
    { type: "cancel" },
    { type: "load", projectId: CHOIR, request: 2 },
  ]);
  assert.equal(transition(moved.state, { type: "loaded", request: 1, intro }).state, moved.state);
  for (const state of [shown, failed, final]) {
    const next = transition(state, other);
    assert.deepEqual(next.state, { name: "loading", request: 2, projectId: CHOIR });
    assert.deepEqual(next.effects, [{ type: "load", projectId: CHOIR, request: 2 }]);
  }
});

test("a refusal says whether another try can help, and only then is one made", () => {
  assert.deepEqual(failed, { name: "failed", request: 1, projectId: TIDE, retry: true });
  assert.deepEqual(final, { name: "failed", request: 1, projectId: TIDE, retry: false });
  const again = transition(failed, { type: "retry" });
  assert.deepEqual(again.state, { name: "loading", request: 2, projectId: TIDE });
  assert.deepEqual(again.effects, [{ type: "load", projectId: TIDE, request: 2 }]);
  assert.equal(
    transition(again.state, { type: "refused", request: 1, retry: true }).state,
    again.state,
  );
  assert.equal(transition(final, { type: "retry" }).state, final);
});

test("an intro is empty when it shows a reader nothing", () => {
  assert.equal(emptyIntro([]), true);
  assert.equal(emptyIntro([{ id: "b1", content: [] }]), true);
  assert.equal(
    emptyIntro([
      {
        id: "b1",
        content: [
          ["p", {}],
          ["p", {}, " \n"],
        ],
      },
    ]),
    true,
  );
  assert.equal(emptyIntro([{ id: "b1", content: [["ul", {}, ["li", {}, ["p", {}]]]] }]), true);
  assert.equal(emptyIntro(intro.blocks), false);
  assert.equal(
    emptyIntro([
      { id: "b1", content: [["p", {}]] },
      { id: "b2", content: [["p", {}, ["strong", {}, "Rota"]]] },
    ]),
    false,
  );
  for (const solid of [
    ["img", { src: "/a.png" }],
    ["figure", { "data-view": "v1" }, "v1"],
    ["hr", {}],
    ["table", {}, ["tbody", {}]],
  ])
    assert.equal(emptyIntro([{ id: "b1", content: [solid] }]), false, solid[0]);
});

test("an intro that opens with the description as a plain paragraph starts after it", () => {
  const blocks = [
    {
      id: "b1",
      content: [
        ["p", {}, "Tide ", ["strong", {}, "notes"], "."],
        ["h2", {}, "Plan"],
      ],
    },
    { id: "b2", content: [["p", {}, "Tide notes."]] },
  ];
  assert.deepEqual(introBlocks(blocks, " Tide  notes. "), [
    { id: "b1", content: [["h2", {}, "Plan"]] },
    blocks[1],
  ]);
  assert.equal(introBlocks(blocks, "Tide notes"), blocks, "another text keeps every node");
  assert.equal(introBlocks(blocks, ""), blocks, "no description drops nothing");
  assert.deepEqual(introBlocks([], "Tide notes."), []);
  const only = [{ id: "b1", content: [["p", {}, "Tide notes."]] }];
  assert.equal(introBlocks(only, "Tide notes."), only, "an intro that is the description stays");
  assert.deepEqual(blocks[0].content.length, 2, "the blocks it was given are untouched");
});

test("an opening node that is more than the description's text is kept", () => {
  const rest = ["h2", {}, "Plan"];
  for (const [name, lead] of [
    ["a link", ["p", {}, "Tide ", ["a", { href: "https://tides.example" }, "notes"], "."]],
    ["a picture", ["p", {}, "Tide notes.", ["img", { src: "/a.png" }]]],
    ["a checkbox", ["p", {}, ["input", { type: "checkbox" }], "Tide notes."]],
    ["a figure", ["p", {}, "Tide notes.", ["figure", { "data-view": "v1" }]]],
    ["a heading", ["h2", {}, "Tide notes."]],
    ["a list", ["ul", {}, ["li", {}, ["p", {}, "Tide notes."]]]],
  ]) {
    const blocks = [{ id: "b1", content: [lead, rest] }];
    assert.equal(introBlocks(blocks, "Tide notes."), blocks, name);
  }
});

const body = {
  identity: { principal: "user:one" },
  access: { canRead: true },
  page_id: "1a160b47-6df1-4983-81eb-489ca5a26812",
  preview: { ...intro, truncated: false },
};
const answering = (make, asked = []) => ({
  asked,
  runtime: {
    fetch: (url, init) => {
      asked.push([String(url), init.signal instanceof AbortSignal]);
      return Promise.resolve(make());
    },
  },
});
const read = (make, principal = "user:one", signal = new AbortController().signal) => {
  const { asked, runtime } = answering(make);
  return { asked, result: readProjectIntro(TIDE, signal, principal, runtime) };
};
const refusal = async (promise) => {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  assert.fail("the read should reject");
};

test("the read asks the Project's discovery for its preview, and takes nothing else", async () => {
  const { asked, result } = read(() => Response.json(body));
  assert.deepEqual(await result, { ...intro, truncated: false });
  assert.deepEqual(asked, [[`/api/connect?project=${TIDE}&sync=automerge&preview=1`, true]]);
});

test("a 401, 403 or 404 is a refusal no retry can change", async () => {
  for (const status of [401, 403, 404]) {
    const error = await refusal(
      read(() => Response.json({ error: "Document access denied" }, { status })).result,
    );
    assert.equal(error.retry, false, String(status));
    // A proxy's page with the same status is as final.
    const page = await refusal(
      read(() => new Response("<h1>no</h1>", { status, headers: { "content-type": "text/html" } }))
        .result,
    );
    assert.equal(page.retry, false, `${status} html`);
  }
});

test("a server failure, a 200 that is not JSON and a deadline can be asked again", async () => {
  const down = await refusal(read(() => Response.json({ error: "no" }, { status: 503 })).result);
  assert.equal(down.retry, true);
  const html = await refusal(
    read(() => new Response("<html>", { headers: { "content-type": "text/html" } })).result,
  );
  assert.equal(html.code, "INVALID_RESPONSE");
  assert.equal(html.retry, true);
  const slow = await refusal(
    readProjectIntro(TIDE, new AbortController().signal, "user:one", {
      fetch: () => new Promise(() => {}),
      timeoutMs: 5,
    }),
  );
  assert.equal(slow.code, "REQUEST_TIMEOUT");
  assert.equal(slow.retry, true);
  assert.equal(introRetryable(new TypeError("Failed to fetch")), true);
  assert.equal(introRetryable(null), true);
});

test("an answer with no preview, in Trash or for another account is final", async () => {
  for (const [name, answer, principal] of [
    ["no preview", { ...body, preview: undefined }],
    ["in Trash", { ...body, trash: { at: 1 } }],
    ["a malformed preview", { ...body, preview: { title: 1 } }],
    ["another account", body, "user:two"],
    ["no account", body, null],
  ]) {
    const error = await refusal(
      read(() => Response.json(answer), principal === undefined ? "user:one" : principal).result,
    );
    assert.equal(error.retry, false, name);
  }
});

test("an aborted signal rejects the read, before and during the request", async () => {
  const before = new AbortController();
  before.abort();
  const early = read(() => Response.json(body), "user:one", before.signal);
  await assert.rejects(early.result);
  assert.deepEqual(early.asked, [], "nothing is asked for a read already dropped");

  const during = new AbortController();
  const pending = readProjectIntro(TIDE, during.signal, "user:one", {
    fetch: (_url, init) =>
      new Promise((_, reject) =>
        init.signal.addEventListener("abort", () => reject(init.signal.reason)),
      ),
  });
  during.abort();
  await assert.rejects(pending);
});
