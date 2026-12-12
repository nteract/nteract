import assert from "node:assert/strict";
import { test } from "node:test";
import { FOLLOW_MODE_IDLE, presenceParticipants, stepFollowMode } from "./follow-mode-machine.ts";

test("stepFollowMode toggles into following and emits scrollToBlock", () => {
  const started = stepFollowMode(FOLLOW_MODE_IDLE, {
    type: "toggle",
    targetKey: "peer:p1",
    blockId: "b2",
  });
  assert.deepEqual(started.state, {
    name: "following",
    targetKey: "peer:p1",
    lastBlockId: "b2",
  });
  assert.deepEqual(started.effect, { type: "scrollToBlock", blockId: "b2" });

  // Toggling the same target stops following
  const stopped = stepFollowMode(started.state, {
    type: "toggle",
    targetKey: "peer:p1",
    blockId: "b2",
  });
  assert.deepEqual(stopped.state, FOLLOW_MODE_IDLE);
  assert.equal(stopped.effect, null);
});

test("stepFollowMode tracks block changes, ignores unchanged blocks, and exits on departure or user scroll", () => {
  const following = stepFollowMode(FOLLOW_MODE_IDLE, {
    type: "toggle",
    targetKey: "agent:kilo",
    blockId: "b1",
  }).state;

  // Same block: no scroll effect
  const same = stepFollowMode(following, {
    type: "presenceUpdated",
    presentKeys: new Set(["agent:kilo"]),
    targetBlockId: "b1",
  });
  assert.equal(same.effect, null);
  assert.equal(same.state.name, "following");

  // Moved to a new block: emits scrollToBlock
  const moved = stepFollowMode(same.state, {
    type: "presenceUpdated",
    presentKeys: new Set(["agent:kilo"]),
    targetBlockId: "b4",
  });
  assert.deepEqual(moved.effect, { type: "scrollToBlock", blockId: "b4" });
  assert.deepEqual(moved.state, {
    name: "following",
    targetKey: "agent:kilo",
    lastBlockId: "b4",
  });

  // Participant departs: returns to idle
  const departed = stepFollowMode(moved.state, {
    type: "presenceUpdated",
    presentKeys: new Set(["peer:other"]),
    targetBlockId: null,
  });
  assert.deepEqual(departed.state, FOLLOW_MODE_IDLE);
  assert.equal(departed.effect, null);

  // User scroll cancels follow mode
  const cancelled = stepFollowMode(moved.state, { type: "userScrolled" });
  assert.deepEqual(cancelled.state, FOLLOW_MODE_IDLE);
  assert.equal(cancelled.effect, null);
});

test("presenceParticipants merges browser peers and agents with marks, colors, and block targets", () => {
  const list = presenceParticipants({
    peers: [
      {
        id: "p1",
        displayName: "Martin Chilvers",
        profile: {
          principal: "user:kilo:martin",
          displayName: "Martin Chilvers",
          driver: "Browser",
        },
        selection: { status: "attached", kind: "caret", block_id: "b1" },
      },
    ],
    agents: [
      {
        key: "k1",
        principal: "user:kilo:kyle",
        displayName: "Kyle Kelley",
        driver: "Kilo",
        agent: "Voice Scribe",
        presence: {
          state: "active",
          targets: [{ kind: "block", block_id: "b3" }],
        },
        progress: [{ progress_id: "pr1", message: "Drafting summary" }],
      },
    ],
  });

  assert.equal(list.length, 2);
  assert.equal(list[0].key, "peer:p1");
  assert.equal(list[0].initials, "MC");
  assert.equal(list[0].blockId, "b1");
  assert.equal(list[0].isEditing, true);

  assert.equal(list[1].key, "agent:k1");
  assert.equal(list[1].driver, "Kilo");
  assert.equal(list[1].name, "Kilo · Voice Scribe");
  assert.equal(list[1].blockId, "b3");
  assert.equal(list[1].status, "Editing");
  assert.equal(list[1].progress.length, 1);
});
