import assert from "node:assert/strict";
import test from "node:test";
import { keyedEditsMachine } from "./keyed-edits.ts";

const edit = (id) => ({ id, op: { op: "patch_rows", source_id: "runs", rows: [{ id }] } });
const run = (events, from = keyedEditsMachine.initial) => {
  let state = from;
  const effects = [];
  for (const event of events) {
    const result = keyedEditsMachine.step(state, event);
    state = result.state;
    effects.push(...result.effects.map((e) => (e.type === "send" ? `send ${e.edit.id}` : e.type)));
  }
  return { state, effects };
};
const added = (id) => ({ type: "edit", edit: edit(id) });

test("edits are sent one at a time, in order", () => {
  const { state, effects } = run([added("a"), added("b"), { type: "saved", revision: 2 }]);
  assert.deepEqual(effects, ["send a", "send b"]);
  assert.equal(state.name, "saving");
  assert.deepEqual(
    [state.queue, state.landed].map((list) => list.map(({ id }) => id)),
    [["b"], ["a"]],
  );
});

test("a landed edit shows until a file at its revision is drawn", () => {
  const saved = run([added("a"), { type: "saved", revision: 5 }]).state;
  assert.equal(run([{ type: "drawn", revision: 4 }], saved).state.landed.length, 1);
  const drawn = run([{ type: "drawn", revision: 6 }], saved).state;
  assert.deepEqual([drawn.name, drawn.landed], ["idle", []]);
});

test("an edit answered after a newer file was drawn doesn't cover that file", () => {
  const { state } = run([
    added("a"),
    { type: "drawn", revision: 3 },
    { type: "saved", revision: 2 },
  ]);
  assert.deepEqual([state.name, state.landed], ["idle", []]);
});

test("an edit with no answer is sent again under its own id; edits behind it wait", () => {
  const { state, effects } = run([
    added("a"),
    { type: "lost" },
    added("b"),
    { type: "retry" },
    { type: "lost" },
    { type: "retry" },
  ]);
  assert.deepEqual(effects, ["send a", "startTimer", "send a", "startTimer", "send a"]);
  assert.equal(state.attempt, 2);
  assert.equal(run([{ type: "saved", revision: 3 }], state).state.attempt, 0);
});

test("a refused edit is dropped with its reason, and the next one goes", () => {
  const { state, effects } = run([
    added("a"),
    added("b"),
    { type: "refused", message: "No row has the id a" },
  ]);
  assert.deepEqual(effects, ["send a", "send b"]);
  assert.equal(state.refused, "No row has the id a");
  assert.deepEqual(state.landed, []);
});

test("every event in every state is answered, and a late one changes nothing", () => {
  const states = {
    idle: keyedEditsMachine.initial,
    saving: run([added("a")]).state,
    waiting: run([added("a"), { type: "lost" }]).state,
  };
  const late = {
    idle: ["saved", "refused", "lost", "retry"],
    saving: ["retry"],
    waiting: ["saved", "refused", "lost"],
  };
  const events = [
    added("z"),
    { type: "saved", revision: 1 },
    { type: "refused", message: "no" },
    { type: "lost" },
    { type: "retry" },
    { type: "drawn", revision: 1 },
  ];
  for (const [name, state] of Object.entries(states))
    for (const event of events)
      assert.equal(
        !!keyedEditsMachine.step(state, event).rejected,
        late[name].includes(event.type),
        `${name} × ${event.type}`,
      );
});
