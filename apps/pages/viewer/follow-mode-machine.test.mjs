import assert from "node:assert/strict";
import { test } from "node:test";
import * as A from "@automerge/automerge";
import { outlineItemForBlock, pageOutline } from "../model/page-outline.ts";
import { richFromSource } from "../model/richtext-test-support.mjs";
import { FOLLOW_MODE_IDLE, presenceParticipants, stepFollowMode } from "./follow-mode-machine.ts";

test("stepFollowMode covers idle state across every event", () => {
  assert.deepEqual(
    stepFollowMode(FOLLOW_MODE_IDLE, {
      type: "presenceUpdated",
      presentKeys: new Set(["peer:p1"]),
      blockId: "b1",
      outlineItemId: "h:b1:0",
    }),
    { state: FOLLOW_MODE_IDLE, effect: null },
  );
  assert.deepEqual(stepFollowMode(FOLLOW_MODE_IDLE, { type: "userScrolled" }), {
    state: FOLLOW_MODE_IDLE,
    effect: null,
  });
  assert.deepEqual(stepFollowMode(FOLLOW_MODE_IDLE, { type: "stop" }), {
    state: FOLLOW_MODE_IDLE,
    effect: null,
  });
  assert.deepEqual(stepFollowMode(FOLLOW_MODE_IDLE, { type: "pageChanged" }), {
    state: FOLLOW_MODE_IDLE,
    effect: null,
  });

  const started = stepFollowMode(FOLLOW_MODE_IDLE, {
    type: "toggle",
    targetKey: "peer:p1",
    blockId: "b1",
    outlineItemId: "h:b1:0",
  });
  assert.deepEqual(started.state, {
    name: "following",
    targetKey: "peer:p1",
    lastTarget: "h:b1:0",
  });
  assert.deepEqual(started.effect, {
    type: "scrollToTarget",
    blockId: "b1",
    outlineItemId: "h:b1:0",
  });
});

test("stepFollowMode tracks within-block section changes, target switches, and exits", () => {
  const following = stepFollowMode(FOLLOW_MODE_IDLE, {
    type: "toggle",
    targetKey: "peer:p1",
    blockId: "b1",
    outlineItemId: "h:b1:0",
  }).state;

  // Same outline item in same block: no scroll effect.
  const unchanged = stepFollowMode(following, {
    type: "presenceUpdated",
    presentKeys: new Set(["peer:p1"]),
    blockId: "b1",
    outlineItemId: "h:b1:0",
  });
  assert.equal(unchanged.effect, null);

  // Moved to a different heading INSIDE THE SAME BLOCK: emits scrollToTarget.
  const movedInBlock = stepFollowMode(unchanged.state, {
    type: "presenceUpdated",
    presentKeys: new Set(["peer:p1"]),
    blockId: "b1",
    outlineItemId: "h:b1:3",
  });
  assert.deepEqual(movedInBlock.effect, {
    type: "scrollToTarget",
    blockId: "b1",
    outlineItemId: "h:b1:3",
  });
  assert.deepEqual(movedInBlock.state, {
    name: "following",
    targetKey: "peer:p1",
    lastTarget: "h:b1:3",
  });

  // Still connected with temporarily cleared selection (e.g. opened toolbar): stays following without scroll.
  const blurred = stepFollowMode(movedInBlock.state, {
    type: "presenceUpdated",
    presentKeys: new Set(["peer:p1"]),
    blockId: null,
    outlineItemId: null,
  });
  assert.equal(blurred.state.name, "following");
  assert.equal(blurred.effect, null);

  // Switching to a different participant while following updates target and scrolls.
  const switched = stepFollowMode(movedInBlock.state, {
    type: "toggle",
    targetKey: "agent:kilo",
    blockId: "b2",
    outlineItemId: "h:b2:0",
  });
  assert.deepEqual(switched.state, {
    name: "following",
    targetKey: "agent:kilo",
    lastTarget: "h:b2:0",
  });
  assert.deepEqual(switched.effect, {
    type: "scrollToTarget",
    blockId: "b2",
    outlineItemId: "h:b2:0",
  });

  // Toggling the same target stops following.
  assert.deepEqual(
    stepFollowMode(switched.state, {
      type: "toggle",
      targetKey: "agent:kilo",
      blockId: "b2",
      outlineItemId: "h:b2:0",
    }),
    { state: FOLLOW_MODE_IDLE, effect: null },
  );

  // Departed, userScrolled, stop, and pageChanged all return to idle.
  assert.deepEqual(
    stepFollowMode(switched.state, {
      type: "presenceUpdated",
      presentKeys: new Set(["peer:other"]),
      blockId: null,
    }),
    { state: FOLLOW_MODE_IDLE, effect: null },
  );
  assert.deepEqual(stepFollowMode(switched.state, { type: "userScrolled" }), {
    state: FOLLOW_MODE_IDLE,
    effect: null,
  });
  assert.deepEqual(stepFollowMode(switched.state, { type: "stop" }), {
    state: FOLLOW_MODE_IDLE,
    effect: null,
  });
  assert.deepEqual(stepFollowMode(switched.state, { type: "pageChanged" }), {
    state: FOLLOW_MODE_IDLE,
    effect: null,
  });
});

test("presenceParticipants projects caretOffset for peers and agents", () => {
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
        selection: { status: "attached", kind: "caret", block_id: "b1", caret_utf16: 420 },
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
          targets: [{ kind: "text", block_id: "b3", start_utf16: 88 }],
        },
        progress: [{ progress_id: "pr1", message: "Drafting summary" }],
      },
    ],
  });

  assert.equal(list.length, 2);
  assert.equal(list[0].caretOffset, 420);
  assert.equal(list[1].caretOffset, 88);
  assert.equal(list[1].name, "Kilo · Voice Scribe");
});

test("presenceParticipants resolves live Automerge cursor text targets without a progress report", () => {
  let doc = A.init();
  doc = A.change(doc, (draft) => {
    draft.blocks = {
      b1: {
        position: "a0",
        markdown: "## First Section\n\nAlpha prose.\n\n## Second Section\n\nBeta prose.",
      },
    };
    richFromSource(draft, "b1");
  });
  const outline = pageOutline(doc);
  const second = outline[1];
  assert.equal(second.text, "Second Section");

  const heads = A.getHeads(doc);
  const cursor = A.getCursor(doc, ["blocks", "b1", "richText"], second.offset + 5, "after");

  const list = presenceParticipants({
    peers: [],
    doc,
    agents: [
      {
        key: "claude-live",
        principal: "user:kilo:kyle",
        displayName: "Kyle",
        driver: "Claude Code",
        presence: {
          state: "active",
          targets: [
            {
              kind: "text",
              block_id: "b1",
              start: cursor,
              end: cursor,
              heads,
            },
          ],
        },
        progress: [],
      },
    ],
  });

  assert.equal(list.length, 1);
  assert.equal(list[0].caretOffset, second.offset + 5);
  assert.equal(list[0].color.background, "#D97757");
  assert.equal(
    outlineItemForBlock(outline, ["b1"], list[0].blockId, { caretOffset: list[0].caretOffset }),
    second.id,
  );
});

test("presenceParticipants uses brand primary colors for single-session agents and hashes duplicates", () => {
  const singles = presenceParticipants({
    peers: [],
    agents: [
      { key: "a1", driver: "Claude Code", progress: [] },
      { key: "a2", driver: "Kilo", progress: [] },
      { key: "a3", driver: "Gemini CLI", progress: [] },
    ],
  });
  assert.deepEqual(
    singles.map((p) => p.color.background),
    ["#D97757", "#EAB308", "#4285F4"],
  );

  const dupes = presenceParticipants({
    peers: [],
    agents: [
      { key: "c1", driver: "Claude Code", agent: "One", progress: [] },
      { key: "c2", driver: "Claude Code", agent: "Two", progress: [] },
    ],
  });
  assert.notEqual(dupes[0].color.background, "#D97757");
  assert.notEqual(dupes[0].color.background, dupes[1].color.background);
});

test("presenceParticipants carries custom agent icon and avatar and suppresses them for peers and verified actors", () => {
  const validAvatar = `/api/agent-avatars/av_${"A".repeat(22)}`;
  const participants = presenceParticipants({
    peers: [{ id: "p1", displayName: "Kyle" }],
    agents: [
      {
        key: "a1",
        driver: "Voice Scribe",
        agent: "Voice Scribe",
        icon: "mic",
        avatar: validAvatar,
        progress: [],
      },
      {
        key: "a2",
        driver: "Agent",
        actor: "agent-7",
        icon: "mic",
        avatar: validAvatar,
        progress: [],
      },
    ],
  });
  assert.equal(participants.find((p) => p.key === "peer:p1").icon, null);
  assert.equal(participants.find((p) => p.key === "peer:p1").avatar, null);
  assert.equal(participants.find((p) => p.key === "agent:a1").icon, "mic");
  assert.equal(participants.find((p) => p.key === "agent:a1").avatar, validAvatar);
  assert.equal(participants.find((p) => p.key === "agent:a2").icon, null);
  assert.equal(participants.find((p) => p.key === "agent:a2").avatar, null);
});
