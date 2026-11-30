import assert from "node:assert/strict";
import { test } from "node:test";
import { listCommentActivity } from "./comment-activity.mjs";
import { world } from "./projects-fixture.mjs";

test("discovery follows the Project catalog, and a watch checks each Page's access", async (t) => {
  const w = await world(t);
  const project = await w.createProject("Review set");
  const inside = await w.createPage({ title: "In Project", project_id: project.project_id });
  const outside = await w.createPage({ title: "Elsewhere" });
  const discover = await w.call("owner", "list_comment_activity", {
    project_id: project.project_id,
  });
  assert.equal(discover.status, 200, JSON.stringify(discover.body));
  assert.deepEqual(
    discover.body.pages.map((page) => page.page_id),
    [inside.body.page_id],
  );
  const watch = [inside, outside].map(({ body }) => ({ page_id: body.page_id }));
  const member = await w.call("member", "list_comment_activity", { watch });
  assert.deepEqual(
    member.body.pages.map((page) => page.error),
    ["inaccessible", "inaccessible"],
  );
  assert.doesNotMatch(JSON.stringify(member.body), /In Project|Elsewhere/);
  for (const args of [
    { watch: [] },
    { watch: [...watch, ...watch] },
    { watch, cursor: "abc" },
    { watch: [{ ...watch[0], comment_revision: "c9999999999999999" }] },
  ])
    assert.equal((await w.call("owner", "list_comment_activity", args)).status, 400);
});

test("a stalled host is unavailable while another Page answers, with no lost baseline", async () => {
  const ids = [crypto.randomUUID(), crypto.randomUUID()];
  const result = await listCommentActivity(
    { watch: ids.map((page_id) => ({ page_id })) },
    {
      list: assert.fail,
      pageTimeoutMs: 30,
      fetchPage: ({ page_id }, signal) =>
        page_id === ids[0]
          ? new Promise((_resolve, reject) =>
              signal.addEventListener("abort", () => reject(signal.reason)),
            )
          : Promise.resolve(
              Response.json({ title: "Available", comment_revision: "c1", messages: [] }),
            ),
      onError: () => {},
    },
  );
  const { pages } = await result.json();
  assert.deepEqual(pages[0], { page_id: ids[0], error: "unavailable" });
  assert.equal(pages[1].comment_revision, "c1");
});
