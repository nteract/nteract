import assert from "node:assert/strict";
import { test } from "node:test";
import { actorKey, isAgentAuthor } from "./comment-actor.mjs";

const principal = "user:fixture:olive";

test("a person writes from the Browser; any other driver is an agent", () => {
  for (const driver of ["Browser", "browser", " BROWSER ", "", undefined])
    assert.equal(isAgentAuthor({ principal, driver }), false, String(driver));
  for (const driver of ["Claude Code", "ChatGPT", "MCP"])
    assert.equal(isAgentAuthor({ principal, driver }), true, driver);
  assert.equal(isAgentAuthor(undefined), false);
});

test("an actor is the account's person, or one named agent on one driver", () => {
  const person = actorKey({ principal, driver: "Browser" });
  assert.equal(actorKey({ principal, displayName: "Olive" }), person);
  assert.notEqual(actorKey({ principal: "user:fixture:gus", driver: "Browser" }), person);
  const claude = actorKey({ principal, driver: "Claude Code", agent: { name: "Claude" } });
  assert.notEqual(claude, person);
  assert.equal(
    actorKey({ principal, driver: "claude code", agent: { name: " claude ", model: "m" } }),
    claude,
  );
  assert.notEqual(
    actorKey({ principal, driver: "Claude Code", agent: { name: "Reviewer" } }),
    claude,
  );
  assert.notEqual(actorKey({ principal, driver: "Claude Code" }), claude);
});
