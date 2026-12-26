import assert from "node:assert/strict";
import { test } from "node:test";
import * as A from "@automerge/automerge/slim";
import { authorOf, actorOf, requireActor, ACTOR_ID_LIMIT } from "../model/author.ts";
import { actorKey, isAgentAuthor } from "../model/comment-actor.ts";
import { applyComment } from "../model/comments.ts";
import { commentsGenesis, COMMENT_AGENT_FEATURE } from "../model/comments-doc.ts";
import { admitCommentChanges } from "../model/comment-authority.ts";
import { projectReadComments } from "../model/read-comments.ts";
import { documentFeatures } from "../model/schema-features.ts";
import { readSource, setSources, sourcesGenesis } from "../model/sources-doc.ts";
import { withDomainAccess } from "./auth.ts";
import { fingerprint } from "./mutations.ts";
import { PageActivity } from "./page-activity.ts";
import { activityIdentity, activitySnapshot, agentKey, presenceLabel } from "../viewer/activity.ts";
import { attribution, bylineText } from "../viewer/comment-thread-display.ts";

const UUID = "11111111-1111-4111-8111-111111111111";

test("authorOf prefers verified actor over client-asserted agent, and keeps agent when no actor is present", () => {
  const verified = authorOf(
    {
      principal: "user:authsu:ada",
      displayName: "Ada",
      driver: "Agent",
      actor: { id: "agent-019e2a99" },
    },
    { name: "spoofed", model: "spoofed-model" },
  );
  assert.deepEqual(verified, {
    principal: "user:authsu:ada",
    displayName: "Ada",
    driver: "Agent",
    actor: { id: "agent-019e2a99" },
  });
  assert.equal("agent" in verified, false);

  const asserted = authorOf(
    {
      principal: "user:kilo:ada",
      displayName: "Ada",
      driver: "Kilo",
    },
    { name: "release agent", model: "claude-opus" },
  );
  assert.deepEqual(asserted, {
    principal: "user:kilo:ada",
    displayName: "Ada",
    driver: "Kilo",
    agent: { name: "release agent", model: "claude-opus" },
  });
  assert.equal("actor" in asserted, false);
});

test("actorOf and requireActor reject malformed actor values with 401 actor_invalid", () => {
  assert.equal(actorOf(null), undefined);
  assert.equal(actorOf({}), undefined);
  assert.equal(actorOf({ id: "" }), undefined);
  assert.equal(actorOf({ id: "x".repeat(ACTOR_ID_LIMIT + 1) }), undefined);
  assert.equal(actorOf({ id: "ok", extra: true }), undefined);
  assert.deepEqual(actorOf({ id: "agent-1" }), { id: "agent-1" });

  assert.equal(requireActor({ principal: "u" }), undefined);
  assert.deepEqual(requireActor({ principal: "u", actor: { id: "agent-1" } }), { id: "agent-1" });
  for (const bad of [null, "", {}, { id: "" }, { id: "a", extra: 1 }, ["a"]]) {
    assert.throws(() => requireActor({ principal: "u", actor: bad }), {
      status: 401,
      code: "actor_invalid",
    });
  }
});

test("synced comment changes cannot carry author.actor, while host comments store and read it", () => {
  const base = commentsGenesis(UUID);
  const page = A.change(A.init(), (doc) => {
    doc.blocks = { b1: { kind: "paragraph", richText: "Hello" } };
  });

  // Host-written comment with verified actor stamps COMMENT_AGENT_FEATURE and reads back.
  let afterHost = A.change(base, (doc) => {
    applyComment(
      doc,
      { action: "add", block_id: "b1", body: "Verified note" },
      {
        principal: "user:authsu:ada",
        displayName: "Ada",
        driver: "Agent",
        actor: { id: "019e2a999999" },
      },
      null,
      { page, role: "editor", agent: { name: "ignored" } },
    );
  });
  assert.ok(documentFeatures(afterHost).includes(COMMENT_AGENT_FEATURE));
  const threads = projectReadComments(page, {}, afterHost);
  assert.equal(threads.length, 1);
  assert.deepEqual(threads[0].messages[0].author, {
    principal: "user:authsu:ada",
    displayName: "Ada",
    driver: "Agent",
    actor: { id: "019e2a999999" },
  });

  // A peer attempting to sync a comment carrying author.actor is refused.
  const peer = A.clone(base);
  const forged = A.change(peer, (doc) => {
    doc.threads.t1 = {
      target: { kind: "block", blockId: "b1" },
      author: {
        principal: "user:authsu:ada",
        displayName: "Ada",
        driver: "Browser",
        actor: { id: "forged-agent" },
      },
      createdAt: "2026-12-08T00:00:00.000Z",
      status: { value: "open", at: "2026-12-08T00:00:00.000Z" },
      messages: {
        m1: {
          richText: "Forged",
          author: {
            principal: "user:authsu:ada",
            displayName: "Ada",
            driver: "Browser",
            actor: { id: "forged-agent" },
          },
          createdAt: "2026-12-08T00:00:00.000Z",
          deletedAt: null,
        },
      },
    };
  });
  const changes = A.getChanges(base, forged);
  const decision = admitCommentChanges(base, changes, "user:authsu:ada", {
    role: "editor",
  });
  assert.equal(decision.ok, false);
  assert.match(decision.reason.message, /actor/i);
});

test("sources-doc validates and preserves both actor and agent writers", () => {
  let doc = sourcesGenesis(UUID);
  const byActor = {
    principal: "user:authsu:ada",
    displayName: "Ada",
    driver: "Agent",
    actor: { id: "019e2a999999" },
  };
  const mediaTypes = new Map([
    ["a".repeat(64), "text/csv"],
    ["b".repeat(64), "text/csv"],
  ]);
  doc = A.change(doc, (draft) => {
    setSources(
      draft,
      [{ op: "set_source", source_id: "s1", name: "Data", asset_id: "a".repeat(64) }],
      { mediaTypes, by: byActor, at: "2026-12-08T00:00:00.000Z" },
    );
  });
  assert.deepEqual(readSource(doc, "s1")?.producer.by, byActor);

  const byAgent = {
    principal: "user:kilo:ada",
    displayName: "Ada",
    driver: "Kilo",
    agent: { name: "release agent", model: "gpt-5" },
  };
  doc = A.change(doc, (draft) => {
    setSources(
      draft,
      [{ op: "set_source", source_id: "s2", name: "Data 2", asset_id: "b".repeat(64) }],
      { mediaTypes, by: byAgent, at: "2026-12-08T00:01:00.000Z" },
    );
  });
  assert.deepEqual(readSource(doc, "s2")?.producer.by, byAgent);
});

test("withDomainAccess rejects a malformed actor, and fingerprint distinguishes verified actors", async () => {
  await assert.rejects(
    withDomainAccess(
      { principal: "user:authsu:ada", actor: { id: "" } },
      { NOTEBOOK_CLOUD_PUBLIC_ORIGIN: "https://pages.example" },
    ),
    { status: 401, code: "oauth_invalid_token" },
  );

  const f1 = await fingerprint(
    "edit_page",
    { nonce: "n1" },
    { principal: "user:authsu:ada", driver: "Agent", actor: { id: "agent-1" } },
  );
  const f2 = await fingerprint(
    "edit_page",
    { nonce: "n1" },
    { principal: "user:authsu:ada", driver: "Agent", actor: { id: "agent-2" } },
  );
  assert.notEqual(f1, f2);
});

test("PageActivity separates verified actors by actor.id and rejects malformed actors", () => {
  const activity = new PageActivity({
    pageId: "p1",
    access: () => ({ canWrite: true, generation: 1 }),
    readAccess: () => ({ canRead: true, generation: 1 }),
    profiles: () => new Map(),
    onChange: () => {},
    now: () => 1_000,
  });
  const base = {
    principal: "user:authsu:ada",
    displayName: "Ada",
    driver: "Agent",
    credentialKind: "oauth",
    expiresAt: 60_000,
  };
  assert.throws(
    () =>
      activity.agentEvent({ ...base, actor: { id: "" } }, "read", [
        { kind: "block", block_id: "b1" },
      ]),
    { status: 401, code: "actor_invalid" },
  );
  assert.equal(
    activity.agentEvent({ ...base, actor: { id: "019e2a111" } }, "read", [
      { kind: "block", block_id: "b1" },
    ]),
    true,
  );
  assert.equal(
    activity.agentEvent({ ...base, actor: { id: "019e2a222" } }, "read", [
      { kind: "block", block_id: "b1" },
    ]),
    true,
  );
  const snapshot = activity.snapshotOf();
  assert.equal(snapshot.agents.length, 2);
  assert.deepEqual(snapshot.agents.map((a) => a.actor?.id).sort(), ["019e2a111", "019e2a222"]);
  const parsed = activitySnapshot(snapshot, 1_000);
  assert.equal(parsed.agents.size, 2);
  const keys = [...parsed.agents.values()].map(agentKey);
  assert.notEqual(keys[0], keys[1]);
});

test("viewer attribution and activity display verified actors as Agent <prefix> and keep client labels as fallback", () => {
  const verifiedAuthor = {
    principal: "user:authsu:ada",
    displayName: "Ada Lovelace",
    driver: "Agent",
    actor: { id: "019e2a999999" },
  };
  assert.equal(isAgentAuthor(verifiedAuthor), true);
  const canonicalVerifiedAuthor = {
    ...verifiedAuthor,
    actor: { id: "agent:authsu:019e2a999999" },
  };
  assert.equal(actorKey(verifiedAuthor), actorKey(canonicalVerifiedAuthor));
  assert.notEqual(
    actorKey(verifiedAuthor),
    actorKey({ ...verifiedAuthor, actor: { id: "019e2b000000" } }),
  );
  for (const sample of [verifiedAuthor, canonicalVerifiedAuthor]) {
    const attr = attribution(sample);
    assert.equal(attr.agent, true);
    assert.equal(attr.name, "Agent 019e2a");
    assert.equal(attr.label, "Agent 019e2a on behalf of Ada Lovelace");
    assert.equal(bylineText(sample), "Agent 019e2a for Ada");

    assert.equal(
      presenceLabel({ displayName: "Ada Lovelace", driver: "Agent", actor: sample.actor }),
      "Agent 019e2a · Ada Lovelace",
    );
    assert.equal(
      activityIdentity({
        displayName: "Ada Lovelace",
        driver: "Agent",
        actor: sample.actor,
      }).label,
      "Agent 019e2a on behalf of Ada Lovelace",
    );
  }

  // Fallback without verified actor preserves existing client-provenance display.
  const kiloAuthor = {
    principal: "user:kilo:ada",
    displayName: "Ada Lovelace",
    driver: "Kilo",
    agent: { name: "Reviewer", model: "claude-opus" },
  };
  const kiloAttr = attribution(kiloAuthor);
  assert.equal(kiloAttr.agent, true);
  assert.equal(kiloAttr.name, "Reviewer");
  assert.equal(kiloAttr.via, "Kilo");
  assert.equal(kiloAttr.model, "claude-opus");
  assert.equal(bylineText(kiloAuthor), "Reviewer via Kilo for Ada");
});
