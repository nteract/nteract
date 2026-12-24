// The Browse picker's machine over every state and event, and PickerWalk's
// interpretation of it: cancelled walks, accounts, and a 401 that can't loop.
import test from "node:test";
import assert from "node:assert/strict";
import { VirtualTimeScheduler } from "rxjs";
import { runTable } from "../shared/machine-test.ts";
import {
  CHECK_FAILED_MESSAGE,
  OTHER_ACCOUNT_MESSAGE,
  PickerWalk,
  REJECT,
  SAME_ACCOUNT_MESSAGE,
  SIGNED_OUT_MESSAGE,
  pickerWalkMachine,
  pickerWalkSpec,
} from "./picker-walk.ts";
import { ACCOUNT_CHANGED, listAllPages } from "./page-list.ts";
import { RECOVERY_RERUNS, SignedOutRecovery } from "./signed-out-recovery.ts";

const closed = { name: "closed" };
const loading = (key = "k1") => ({ name: "loading", principal: "alice", key });
const refreshing = (key = "k1") => ({ name: "refreshing", principal: "alice", key });
const ready = { name: "ready", principal: "alice" };
const checking = { name: "checking", principal: "alice", after: 2 };
const failed = { name: "failed", principal: "alice", message: "Couldn't reach Pages" };
const open = (seeded = false) => ({ type: "open", principal: "alice", key: "k2", seeded });
const loaded = (key = "k1") => ({ type: "loaded", key });
const progress = (key = "k1") => ({ type: "progress", key });
const failure = (key = "k1") => ({ type: "failed", key, message: "Couldn't reach Pages" });
const stays = (state, reason) => ({ state, effects: [], rejected: reason });
const shut = { state: closed, effects: [{ type: "cancel" }, { type: "clear" }] };
const refused = { type: "refused" };
const foreign = (key = "k1") => ({ type: "foreign", key, after: 2 });
const settled = (principal = "alice", { outcome = "answered", generation = 3 } = {}) => ({
  type: "settled",
  principal,
  outcome,
  generation,
});
const signedOut = {
  state: { name: "failed", principal: "alice", message: SIGNED_OUT_MESSAGE },
  effects: [{ type: "cancel" }, { type: "clear" }, { type: "report", message: SIGNED_OUT_MESSAGE }],
};

const ROWS = [
  {
    label: "opening walks every Page",
    case: "fresh",
    state: closed,
    event: open(),
    expect: {
      state: loading("k2"),
      effects: [{ type: "fetch", key: "k2", principal: "alice" }],
    },
  },
  {
    label: "opening paints the library's remembered first page while it walks",
    case: "seeded",
    state: closed,
    event: open(true),
    expect: {
      state: refreshing("k2"),
      effects: [
        { type: "paint", principal: "alice" },
        { type: "fetch", key: "k2", principal: "alice" },
      ],
    },
  },
  { state: closed, event: loaded(), expect: stays(closed, REJECT.idle) },
  { state: closed, event: progress(), expect: stays(closed, REJECT.idle) },
  { state: closed, event: failure(), expect: stays(closed, REJECT.idle) },
  { state: closed, event: { type: "close" }, expect: stays(closed, REJECT.closed) },
  { state: closed, event: { type: "forget" }, expect: stays(closed, REJECT.closed) },
  { state: closed, event: refused, expect: stays(closed, REJECT.closed) },
  { state: closed, event: foreign(), expect: stays(closed, REJECT.idle) },
  { state: closed, event: settled(), expect: stays(closed, REJECT.unchecked) },
  ...[loading(), refreshing()].flatMap((walking) => [
    { state: walking, event: open(), expect: stays(walking, REJECT.open) },
    {
      label: `${walking.name}: the Pages listed so far show while the walk goes on`,
      case: "current",
      state: walking,
      event: progress(),
      expect: { state: refreshing(), effects: [{ type: "show", key: "k1" }] },
    },
    {
      label: `${walking.name}: a cancelled walk's progress is ignored`,
      case: "stale",
      state: walking,
      event: progress("k0"),
      expect: stays(walking, REJECT.stale),
    },
    {
      label: `${walking.name}: the walk's rows show`,
      case: "current",
      state: walking,
      event: loaded(),
      expect: { state: ready, effects: [{ type: "show", key: "k1" }] },
    },
    {
      label: `${walking.name}: a cancelled walk's answer is ignored`,
      case: "stale",
      state: walking,
      event: loaded("k0"),
      expect: stays(walking, REJECT.stale),
    },
    {
      label: `${walking.name}: a failed walk lists nothing and reports`,
      case: "current",
      state: walking,
      event: failure(),
      expect: {
        state: failed,
        effects: [{ type: "clear" }, { type: "report", message: "Couldn't reach Pages" }],
      },
    },
    {
      label: `${walking.name}: a cancelled walk's failure is ignored`,
      case: "stale",
      state: walking,
      event: failure("k0"),
      expect: stays(walking, REJECT.stale),
    },
    {
      label: `${walking.name}: closing cancels the walk`,
      state: walking,
      event: { type: "close" },
      expect: shut,
    },
    {
      label: `${walking.name}: forgetting the account closes without walking again`,
      state: walking,
      event: { type: "forget" },
      expect: shut,
    },
    {
      label: `${walking.name}: a 401 cancels the walk and stays open to say so`,
      state: walking,
      event: refused,
      expect: signedOut,
    },
    {
      label: `${walking.name}: a walk answered for another account waits on a session check`,
      case: "current",
      state: walking,
      event: foreign(),
      expect: {
        state: checking,
        effects: [
          { type: "clear" },
          { type: "report", message: OTHER_ACCOUNT_MESSAGE },
          { type: "recheck" },
        ],
      },
    },
    {
      label: `${walking.name}: a cancelled walk's other account is ignored`,
      case: "stale",
      state: walking,
      event: foreign("k0"),
      expect: stays(walking, REJECT.stale),
    },
    { state: walking, event: settled(), expect: stays(walking, REJECT.unchecked) },
  ]),
  { state: checking, event: open(), expect: stays(checking, REJECT.open) },
  { state: checking, event: loaded(), expect: stays(checking, REJECT.idle) },
  { state: checking, event: progress(), expect: stays(checking, REJECT.idle) },
  { state: checking, event: failure(), expect: stays(checking, REJECT.idle) },
  { state: checking, event: foreign(), expect: stays(checking, REJECT.idle) },
  { state: checking, event: { type: "close" }, expect: shut },
  { state: checking, event: { type: "forget" }, expect: shut },
  {
    label: "checking: a 401 says the server asked to sign in again",
    state: checking,
    event: refused,
    expect: signedOut,
  },
  {
    label: "checking: the same account means try again",
    case: "same",
    state: checking,
    event: settled(),
    expect: {
      state: { name: "failed", principal: "alice", message: SAME_ACCOUNT_MESSAGE },
      effects: [{ type: "report", message: SAME_ACCOUNT_MESSAGE }],
    },
  },
  {
    label: "checking: another account closes the picker",
    case: "changed",
    state: checking,
    event: settled("bob"),
    expect: shut,
  },
  {
    label: "checking: a check that couldn't answer says so",
    case: "failed",
    state: checking,
    event: settled("alice", { outcome: "failed" }),
    expect: {
      state: { name: "failed", principal: "alice", message: CHECK_FAILED_MESSAGE },
      effects: [{ type: "report", message: CHECK_FAILED_MESSAGE }],
    },
  },
  {
    label: "checking: a check that started before the walk's answer makes it ask again",
    case: "stale",
    state: checking,
    event: settled("alice", { generation: 2 }),
    expect: { state: checking, effects: [{ type: "recheck" }] },
  },
  ...[ready, failed].flatMap((still) => [
    { state: still, event: open(), expect: stays(still, REJECT.open) },
    { state: still, event: loaded(), expect: stays(still, REJECT.idle) },
    { state: still, event: progress(), expect: stays(still, REJECT.idle) },
    { state: still, event: failure(), expect: stays(still, REJECT.idle) },
    { state: still, event: { type: "close" }, expect: shut },
    { state: still, event: { type: "forget" }, expect: shut },
    {
      label: `${still.name}: a 401 drops the rows and says why`,
      state: still,
      event: refused,
      expect: signedOut,
    },
    { state: still, event: foreign(), expect: stays(still, REJECT.idle) },
  ]),
  { state: ready, event: settled(), expect: stays(ready, REJECT.unchecked) },
  {
    label: "failed: a session check changes nothing once the picker said why",
    state: failed,
    event: settled(),
    expect: stays(failed, REJECT.unchecked),
  },
];

test("the picker table runs through the pure machine", async () => {
  assert.deepEqual(await runTable(pickerWalkMachine, ROWS), {
    rows: ROWS.length,
    pairs: pickerWalkSpec.states.length * pickerWalkSpec.events.length,
    unreachable: 0,
    cases: 22,
  });
});

function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => ((resolve = yes), (reject = no)));
  return { promise, resolve, reject };
}
const settle = () => new Promise((resolve) => setImmediate(resolve));
/** A session check that started after the walk answered (the harness's
 * generation stays 0) and found `principal`. */
const answered = (principal) => ({ principal, outcome: "answered", generation: 1 });

function harness({ seed = () => null } = {}) {
  const walks = [];
  const reports = [];
  const others = [];
  let n = 0;
  const picker = new PickerWalk({
    walk: ({ principal, signal, scope, progress }) => {
      const reply = deferred();
      walks.push({ principal, signal, scope, progress, ...reply });
      return reply.promise;
    },
    seed,
    report: (message) => reports.push(message),
    onOtherAccount: () => others.push(true),
    newKey: () => `k${++n}`,
  });
  return {
    picker,
    walks,
    reports,
    others,
    titles: () => picker.store.snapshot().items.map((page) => page.title),
  };
}

test("no account, no walk", () => {
  const { picker, walks } = harness();
  assert.equal(picker.open(null), false);
  assert.equal(picker.open(""), false);
  assert.equal(picker.state.name, "closed");
  assert.equal(walks.length, 0);
});

test("closing cancels the walk, and a reopen never shows the earlier one", async () => {
  const { picker, walks, titles } = harness();
  picker.open("alice");
  picker.close();
  assert.equal(walks[0].signal.aborted, true, "the walk stops between pages");
  picker.open("alice");
  walks[0].resolve({ pages: [{ title: "Old" }], principal: "alice" });
  await settle();
  assert.deepEqual(titles(), [], "the cancelled walk shows nothing");
  assert.equal(picker.state.name, "loading");
  walks[1].resolve({ pages: [{ title: "New" }], principal: "alice" });
  await settle();
  assert.deepEqual(titles(), ["New"]);
  picker.close();
  assert.deepEqual(titles(), [], "a closed picker holds no rows");
});

test("a walk shows only for its account; an older API's answer shows", async () => {
  const { picker, walks, titles, reports, others } = harness();
  picker.open("alice");
  walks[0].resolve({ pages: [{ title: "Bob's" }], principal: "bob" });
  await settle();
  assert.deepEqual(titles(), []);
  assert.equal(picker.state.name, "checking");
  assert.deepEqual(reports, [OTHER_ACCOUNT_MESSAGE]);
  assert.equal(others.length, 1, "the shell checks the session");
  picker.close();
  picker.open("alice");
  walks[1].resolve({ pages: [{ title: "Anyone's" }] });
  await settle();
  assert.deepEqual(titles(), ["Anyone's"]);
});

test("the Pages listed so far show while the walk asks for more", async () => {
  const { picker, walks, titles } = harness();
  picker.open("alice");
  walks[0].progress({ pages: [{ title: "First" }], principal: "alice" });
  assert.equal(picker.state.name, "refreshing");
  assert.deepEqual(titles(), ["First"]);
  // Progress for another account shows nothing; the answer settles it.
  walks[0].progress({ pages: [{ title: "Bob's" }], principal: "bob" });
  assert.deepEqual(titles(), ["First"]);
  walks[0].resolve({ pages: [{ title: "First" }, { title: "Second" }], principal: "alice" });
  await settle();
  assert.equal(picker.state.name, "ready");
  assert.deepEqual(titles(), ["First", "Second"]);
  // A closed walk's progress never paints the next opening.
  picker.close();
  picker.open("alice");
  walks[0].progress({ pages: [{ title: "Late" }], principal: "alice" });
  assert.equal(picker.state.name, "loading");
  assert.deepEqual(titles(), []);
});

test("a scoped walk is handed its scope; each opening names its own", () => {
  const { picker, walks } = harness();
  picker.open("alice", "prj_a");
  assert.equal(walks[0].scope, "prj_a");
  assert.equal(picker.open("alice", "prj_b"), false, "already open");
  picker.close();
  picker.open("alice", "prj_b");
  assert.equal(walks[1].scope, "prj_b");
  picker.close();
  picker.open("alice");
  assert.equal(walks[2].scope, null);
});

test("a walk publishes each response but its last through progress", async () => {
  const seen = [];
  let request = 0;
  const result = await listAllPages(
    async (_operation, args) => {
      assert.equal(args.project_id, "prj_a");
      request++;
      return {
        pages: [{ page_id: `p${request}` }],
        next_cursor: request < 3 ? `c${request}` : null,
        principal: "alice",
      };
    },
    { projectId: "prj_a", progress: (sofar) => seen.push(sofar.pages.map((page) => page.page_id)) },
  );
  assert.deepEqual(seen, [["p1"], ["p1", "p2"]]);
  assert.deepEqual(
    result.pages.map((page) => page.page_id),
    ["p1", "p2", "p3"],
  );
});

test("a remembered first page paints while the walk runs", async () => {
  const { picker, walks, titles } = harness({
    seed: (principal) => (principal === "alice" ? [{ title: "Remembered" }] : null),
  });
  picker.open("alice");
  assert.equal(picker.state.name, "refreshing");
  assert.deepEqual(titles(), ["Remembered"]);
  walks[0].reject(new TypeError("Failed to fetch"));
  await settle();
  assert.equal(picker.state.name, "failed");
  assert.deepEqual(titles(), [], "a failed walk drops what it painted");
});

test("a 401 with the picker open makes one request, however long it waits", async () => {
  // The shell's wiring: every refused tool call tells the picker, and the
  // session check closes it if the account changed or signed out. Every
  // list_pages answers 401.
  const scheduler = new VirtualTimeScheduler();
  const reports = [];
  let calls = 0;
  let signedIn = true;
  let picker;
  const call = async () => {
    calls++;
    const error = Object.assign(Error("Sign in required"), {
      status: 401,
      code: "unauthenticated",
    });
    picker.refused();
    // The session check answers later: still signed in, or signed out.
    queueMicrotask(() => {
      if (!signedIn) picker.forget();
    });
    throw error;
  };
  const wait = async () => {
    for (let tick = 0; tick < 100; tick++) {
      scheduler.schedule(() => {}, 1000);
      scheduler.flush();
      await settle();
    }
  };
  picker = new PickerWalk({
    walk: ({ signal }) => listAllPages(call, { signal }),
    report: (message) => reports.push(message),
  });
  picker.open("alice");
  await wait();
  assert.equal(calls, 1, "signed in: one request");
  assert.equal(picker.state.name, "failed", "the picker stays open");
  assert.deepEqual(reports, [SIGNED_OUT_MESSAGE], "and says why its rows went");
  assert.deepEqual(picker.store.snapshot().items, []);
  // Reopening is the person's retry, and walks once more.
  picker.close();
  signedIn = false;
  calls = 0;
  picker.open("alice");
  await wait();
  assert.equal(calls, 1, "signed out: one request");
  assert.equal(picker.state.name, "closed", "the session check closed it");
  calls = 0;
  assert.equal(picker.open(null), false);
  await wait();
  assert.equal(calls, 0, "no account, no walk");
});

test("a walk whose pages change account partway asks who is signed in", async () => {
  const { picker, walks, reports, others } = harness();
  picker.open("alice");
  walks[0].reject(
    Object.assign(Error("The account changed while Pages were listed. Try again."), {
      code: ACCOUNT_CHANGED,
    }),
  );
  await settle();
  assert.equal(picker.state.name, "checking");
  assert.deepEqual(reports, [OTHER_ACCOUNT_MESSAGE]);
  assert.equal(others.length, 1, "the shell checks the session");
  // Any other failure only reports.
  picker.close();
  picker.open("alice");
  walks[1].reject(new Error("Couldn't reach Pages"));
  await settle();
  assert.deepEqual(reports, [OTHER_ACCOUNT_MESSAGE, "Couldn't reach Pages"]);
  assert.equal(others.length, 1);
  assert.equal(picker.settled(answered("alice")), false, "a check now has nothing to say");
  assert.equal(walks.length, 2);
});

test("once the session check finds the same account, the picker says to try again", async () => {
  const { picker, walks, reports, others } = harness();
  picker.open("alice");
  walks[0].resolve({ pages: [{ title: "Bob's" }], principal: "bob" });
  await settle();
  assert.equal(picker.settled(answered(null)), false, "no account, nothing to compare");
  assert.equal(picker.settled(answered("alice")), true);
  assert.equal(picker.state.name, "failed");
  assert.deepEqual(reports, [OTHER_ACCOUNT_MESSAGE, SAME_ACCOUNT_MESSAGE]);
  assert.equal(picker.settled(answered("alice")), false, "said once");
  assert.equal(walks.length, 1, "and nothing walks again until the person reopens");
  assert.equal(others.length, 1);
  // Reopening is the retry.
  picker.close();
  picker.open("alice");
  assert.equal(walks.length, 2);
  // A check that finds another account closes a picker waiting on it.
  walks[1].reject(Object.assign(Error("The account changed"), { code: ACCOUNT_CHANGED }));
  await settle();
  assert.equal(picker.settled(answered("bob")), true);
  assert.equal(picker.state.name, "closed");
  assert.deepEqual(picker.store.snapshot().items, []);
});

test("a server that keeps answering the walk for another account costs one walk", async () => {
  // The shell's wiring around the real recovery: every walk answers for Bob,
  // every session check says Alice, and a recovery's end settles the picker.
  const walks = [];
  const reports = [];
  let checks = 0;
  let picker;
  const recovery = new SignedOutRecovery({
    forget: () => picker.refused(),
    check: async () => {
      checks++;
    },
    done: (result) => picker.settled({ principal: "alice", ...result }),
  });
  picker = new PickerWalk({
    walk: async () => {
      walks.push(true);
      return { pages: [{ title: "Bob's" }], principal: "bob" };
    },
    report: (message) => reports.push(message),
    onOtherAccount: () => recovery.otherAccount(),
    generation: () => recovery.generation,
  });
  picker.open("alice");
  for (let i = 0; i < 20; i++) await settle();
  assert.equal(walks.length, 1);
  assert.equal(checks, 1, "one session check");
  assert.equal(recovery.state.name, "idle");
  assert.equal(picker.state.name, "failed");
  assert.deepEqual(reports, [OTHER_ACCOUNT_MESSAGE, SAME_ACCOUNT_MESSAGE]);
});

test("a 401 drops what the picker shows; a closed picker ignores it", async () => {
  const { picker, walks, reports, titles } = harness();
  assert.equal(picker.refused(), false, "nothing to say while closed");
  picker.open("alice");
  walks[0].resolve({ pages: [{ title: "Roadmap" }], principal: "alice" });
  await settle();
  assert.deepEqual(titles(), ["Roadmap"]);
  // Some other request was refused while the picker shows its rows.
  assert.equal(picker.refused(), true);
  assert.deepEqual(titles(), []);
  assert.equal(picker.state.name, "failed");
  assert.deepEqual(reports, [SIGNED_OUT_MESSAGE]);
  // A 401 during a walk cancels it; its answer never shows.
  picker.close();
  picker.open("alice");
  picker.refused();
  assert.equal(walks[1].signal.aborted, true);
  walks[1].resolve({ pages: [{ title: "Late" }], principal: "alice" });
  await settle();
  assert.deepEqual(titles(), []);
  assert.equal(picker.state.name, "failed");
});

/** The shell's wiring around the real recovery, with session checks that
 * answer when the test says: `check(n)` is the nth, `answer(n, outcome)`
 * settles it. Every walk answers for Bob, and a recovery's end settles the
 * picker with Alice signed in. */
function recoveryShell() {
  const sessions = [];
  const reports = [];
  const walks = [];
  let picker;
  const recovery = new SignedOutRecovery({
    forget: () => picker.refused(),
    check: () => {
      const session = deferred();
      sessions.push(session);
      return session.promise;
    },
    done: (result) => picker.settled({ principal: "alice", ...result }),
  });
  picker = new PickerWalk({
    walk: async () => {
      walks.push(true);
      return { pages: [{ title: "Bob's" }], principal: "bob" };
    },
    report: (message) => reports.push(message),
    onOtherAccount: () => recovery.otherAccount(),
    generation: () => recovery.generation,
  });
  const answer = async (n, outcome = "answered") => {
    if (outcome === "answered") sessions[n].resolve();
    else sessions[n].reject(Object.assign(Error("Service unavailable"), { status: 503 }));
    for (let i = 0; i < 5; i++) await settle();
  };
  return { picker, recovery, sessions, reports, walks, answer };
}

test("a session check that couldn't answer tells the picker so, not that the account is the same", async () => {
  const { picker, sessions, reports, walks, answer } = recoveryShell();
  picker.open("alice");
  for (let i = 0; i < 5; i++) await settle();
  assert.equal(picker.state.name, "checking");
  assert.equal(sessions.length, 1);
  await answer(0, "failed");
  assert.equal(picker.state.name, "failed");
  assert.deepEqual(reports, [OTHER_ACCOUNT_MESSAGE, CHECK_FAILED_MESSAGE]);
  assert.equal(walks.length, 1);
  assert.equal(sessions.length, 1);
});

test("a check already on its last rerun when the walk answers doesn't settle the picker", async () => {
  const { picker, recovery, sessions, reports, walks, answer } = recoveryShell();
  // Other requests keep answering for Bob, so the recovery runs its check
  // again up to the cap. The last allowed rerun is in flight.
  recovery.otherAccount();
  for (let n = 0; n < RECOVERY_RERUNS; n++) {
    recovery.otherAccount();
    await answer(n);
  }
  assert.equal(sessions.length, 1 + RECOVERY_RERUNS);
  assert.equal(recovery.state.reruns, RECOVERY_RERUNS);
  // The walk's answer for Bob lands now, while that check runs.
  picker.open("alice");
  for (let i = 0; i < 5; i++) await settle();
  assert.equal(picker.state.name, "checking");
  // That check started before the walk's answer: its verdict says nothing
  // about it, so the picker asks again and a new check starts.
  await answer(RECOVERY_RERUNS);
  assert.equal(picker.state.name, "checking");
  assert.deepEqual(reports, [OTHER_ACCOUNT_MESSAGE]);
  assert.equal(sessions.length, 2 + RECOVERY_RERUNS, "one more check, for the picker");
  // Only a check that started after the answer settles it.
  await answer(1 + RECOVERY_RERUNS);
  assert.equal(picker.state.name, "failed");
  assert.deepEqual(reports, [OTHER_ACCOUNT_MESSAGE, SAME_ACCOUNT_MESSAGE]);
  assert.equal(recovery.state.name, "idle");
  assert.equal(sessions.length, 2 + RECOVERY_RERUNS);
  assert.equal(walks.length, 1);
});
