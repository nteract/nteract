import assert from "node:assert/strict";
import { test } from "node:test";
import {
  handleSlackPreview,
  slackPageId,
  slackPreviewEntity,
  slackProjectPreviewEntity,
  slackTarget,
  verifySlackSignature,
} from "./slack-previews.ts";

const origin = "https://pages.invalid";
const id = "12345678-1234-4123-8123-123456789abc";
const secret = "test-signing-secret";
const env = {
  PAGES_SLACK_SIGNING_SECRET: secret,
  PAGES_SLACK_TEAM_ID: "T_TEST",
  PAGES_SLACK_BOT_TOKEN: "test-bot-token",
  NOTEBOOK_CLOUD_PUBLIC_ORIGIN: origin,
  PAGES: {
    getByName: () => ({
      fetch: async () =>
        Response.json({
          title: "Published",
          description: "Approved",
          author: "Kyle Kelley",
          revision: 2,
          mime_type: "image/png",
          published_at: "2026-11-14T12:00:00Z",
          owner: "must-not-leak",
          asset_id: "must-not-leak",
        }),
    }),
  },
};
async function signed(body, timestamp = String(Math.floor(Date.now() / 1000))) {
  const raw = JSON.stringify(body);
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const bytes = new Uint8Array(
    await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`v0:${timestamp}:${raw}`)),
  );
  const signature = "v0=" + [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
  return new Request(`${origin}/api/slack/events`, {
    method: "POST",
    body: raw,
    headers: { "x-slack-signature": signature, "x-slack-request-timestamp": timestamp },
  });
}
test("Slack signatures reject tampering and expired deliveries before any API call", async () => {
  assert.equal(await verifySlackSignature("x", "0", "v0=" + "a".repeat(64), secret), false);
  const request = await signed({ type: "url_verification", challenge: "challenge" });
  assert.deepEqual(await (await handleSlackPreview(request, env)).json(), {
    challenge: "challenge",
  });
  const bad = await signed({ type: "url_verification", challenge: "challenge" }, "1000000000");
  await assert.rejects(handleSlackPreview(bad, env), { status: 401 });
  const wrongTeam = await signed({ type: "event_callback", team_id: "T_OTHER" });
  await assert.rejects(handleSlackPreview(wrongTeam, env), { status: 403 });
  assert.equal((await handleSlackPreview(new Request(origin), {})).status, 404);
});
test("Work Objects unfurl only published fields, including images; composer and details use the proper targets", async () => {
  const calls = [];
  const send = async (url, options) => {
    calls.push({ url, body: JSON.parse(options.body) });
    return Response.json({ ok: true });
  };
  await handleSlackPreview(
    await signed({
      type: "event_callback",
      team_id: "T_TEST",
      event: {
        type: "link_shared",
        source: "composer",
        unfurl_id: "composer-id",
        links: [{ url: `${origin}/p/${id}` }, { url: `https://foreign.invalid/p/${id}` }],
      },
    }),
    env,
    { send },
  );
  assert.equal(calls[0].body.unfurl_id, "composer-id");
  assert.equal(calls[0].body.metadata.entities.length, 1);
  assert.equal(
    calls[0].body.metadata.entities[0].entity_payload.fields.description.value,
    "by Kyle Kelley · Approved",
  );
  assert.match(
    calls[0].body.metadata.entities[0].entity_payload.fields.preview.image_url,
    /preview.png\?v=2$/,
  );
  assert.doesNotMatch(JSON.stringify(calls), /must-not-leak/);
  await handleSlackPreview(
    await signed({
      type: "event_callback",
      team_id: "T_TEST",
      event: {
        type: "entity_details_requested",
        trigger_id: "trigger",
        entity_url: `${origin}/p/${id}`,
      },
    }),
    env,
    { send },
  );
  assert.equal(calls[1].url, "https://slack.com/api/entity.presentDetails");
  assert.equal(calls[1].body.trigger_id, "trigger");
  assert.equal(calls[1].body.metadata.app_unfurl_url, undefined);
});
test("private and removed Pages return generic metadata without inferring access from Slack", () => {
  const entity = slackPreviewEntity(origin, id, null);
  assert.equal(entity.entity_payload.attributes.title.text, "Pages");
  assert.equal(entity.entity_payload.fields.preview, undefined);
  assert.equal(slackPageId(`${origin}.evil/p/${id}`, origin), null);
  assert.equal(slackPageId(`${origin}/p/${id}/preview.json`, origin), null);
  assert.equal(slackPageId(`${origin}/p/${id}#section`, origin), id);
});
test("Slack delivery errors are retriable, never acknowledged as delivered", async () => {
  await assert.rejects(
    handleSlackPreview(
      await signed({
        type: "event_callback",
        team_id: "T_TEST",
        event: {
          type: "link_shared",
          channel: "C_TEST",
          message_ts: "1.2",
          links: [{ url: `${origin}/p/${id}` }],
        },
      }),
      env,
      { send: async () => Response.json({ ok: false, error: "ratelimited" }) },
    ),
    { status: 503 },
  );
});

test("slugged links resolve to the same published Page and asset paths do not", () => {
  assert.equal(slackPageId(`${origin}/p/${id}/My-Page`, origin), id);
  assert.equal(slackPageId(`${origin}/p/${id}/preview.png`, origin), null);
  assert.equal(slackPageId(`${origin}/p/${id}/preview.json`, origin), null);
});

test("slackTarget resolves Pages and Projects (including slugs) and rejects /s/ and asset paths", () => {
  const projectId = `prj_${id}`;
  const legacyProjectId = `sp_${id}`;
  assert.deepEqual(slackTarget(`${origin}/p/${id}`, origin), { kind: "page", pageId: id });
  assert.deepEqual(slackTarget(`${origin}/p/${id}/My-Page`, origin), { kind: "page", pageId: id });
  assert.deepEqual(slackTarget(`${origin}/project/${projectId}`, origin), {
    kind: "project",
    projectId,
  });
  assert.deepEqual(slackTarget(`${origin}/project/${legacyProjectId}`, origin), {
    kind: "project",
    projectId: legacyProjectId,
  });
  assert.deepEqual(slackTarget(`${origin}/project/${projectId}/Launch-Plan`, origin), {
    kind: "project",
    projectId,
  });
  assert.equal(slackTarget(`${origin}/s/${projectId}`, origin), null);
  assert.equal(slackTarget(`${origin}/s/${legacyProjectId}`, origin), null);
  assert.equal(slackTarget(`${origin}/s/${projectId}/Launch-Plan#intro`, origin), null);
  assert.equal(slackPageId(`${origin}/project/${projectId}`, origin), null);
  assert.equal(slackTarget(`${origin}/project/${projectId}/preview.json`, origin), null);
  assert.equal(slackTarget(`${origin}/project/${projectId}/preview.png`, origin), null);
  assert.equal(slackTarget(`${origin}/s/${projectId}/preview.png`, origin), null);
  assert.equal(slackTarget(`${origin}.evil/project/${projectId}`, origin), null);
  assert.equal(slackTarget(`https://user:pass@pages.invalid/project/${projectId}`, origin), null);
  assert.equal(slackTarget(`${origin}/project/not-a-project`, origin), null);
});

test("Project Slack unfurls and details emit /project/<id> URLs and never expose document_id", async () => {
  const projectId = `prj_${id}`;
  const docPageId = "87654321-4321-4321-8321-cba987654321";
  const missingProjectId = "prj_00000000-0000-4000-8000-000000000000";
  const projectEnv = {
    ...env,
    PROJECTS: {
      getByName: (name) => ({
        fetch: async () =>
          name === projectId
            ? Response.json({ owner: "owner-1", page_id: docPageId })
            : new Response(null, { status: 404 }),
      }),
    },
    CATALOGS: {
      getByName: () => ({
        fetch: async () => Response.json({ ok: true }),
      }),
    },
    PAGES: {
      getByName: (name) => ({
        fetch: async (req) => {
          const path = new URL(req.url).pathname;
          if (path === "/internal/content-target") return Response.json({ ok: true });
          if (name === docPageId)
            return Response.json({
              title: "Project Launch",
              description: "Approved project summary",
              author: "Kyle Kelley",
              revision: 2,
              mime_type: "image/png",
              published_at: "2026-11-14T12:00:00Z",
              owner: "must-not-leak",
              asset_id: "must-not-leak",
            });
          return new Response(null, { status: 404 });
        },
      }),
    },
  };
  const calls = [];
  const send = async (url, options) => {
    calls.push({ url, body: JSON.parse(options.body) });
    return Response.json({ ok: true });
  };
  await handleSlackPreview(
    await signed({
      type: "event_callback",
      team_id: "T_TEST",
      event: {
        type: "link_shared",
        source: "composer",
        unfurl_id: "composer-project",
        links: [
          { url: `${origin}/project/${projectId}` },
          { url: `${origin}/s/${projectId}` },
          { url: `${origin}/project/${missingProjectId}` },
        ],
      },
    }),
    projectEnv,
    { send },
  );
  assert.equal(calls.length, 1);
  assert.equal(calls[0].body.metadata.entities.length, 2);
  const [publishedEntity, missingEntity] = calls[0].body.metadata.entities;
  assert.equal(publishedEntity.app_unfurl_url, `${origin}/project/${projectId}`);
  assert.equal(publishedEntity.url, `${origin}/project/${projectId}`);
  assert.deepEqual(publishedEntity.external_ref, { id: projectId, type: "pages.project" });
  assert.equal(publishedEntity.entity_payload.attributes.display_type, "Project");
  assert.equal(
    publishedEntity.entity_payload.attributes.full_size_preview.preview_url,
    `${origin}/project/${projectId}/preview.png?v=2`,
  );
  assert.equal(
    publishedEntity.entity_payload.fields.preview.image_url,
    `${origin}/project/${projectId}/preview.png?v=2`,
  );
  assert.equal(
    publishedEntity.entity_payload.fields.description.value,
    "by Kyle Kelley · Approved project summary",
  );
  assert.equal(missingEntity.url, `${origin}/project/${missingProjectId}`);
  assert.deepEqual(missingEntity.external_ref, { id: missingProjectId, type: "pages.project" });
  assert.equal(missingEntity.entity_payload.attributes.title.text, "Pages");
  assert.equal(missingEntity.entity_payload.attributes.display_type, "Project");
  assert.equal(missingEntity.entity_payload.fields.preview, undefined);
  assert.deepEqual(
    missingEntity,
    slackProjectPreviewEntity(
      origin,
      missingProjectId,
      null,
      `${origin}/project/${missingProjectId}`,
    ),
  );

  await handleSlackPreview(
    await signed({
      type: "event_callback",
      team_id: "T_TEST",
      event: {
        type: "entity_details_requested",
        trigger_id: "project-trigger",
        entity_url: `${origin}/project/${projectId}`,
      },
    }),
    projectEnv,
    { send },
  );
  assert.equal(calls.length, 2);
  assert.equal(calls[1].url, "https://slack.com/api/entity.presentDetails");
  assert.equal(calls[1].body.metadata.url, `${origin}/project/${projectId}`);
  assert.deepEqual(calls[1].body.metadata.external_ref, { id: projectId, type: "pages.project" });
  assert.equal(calls[1].body.metadata.app_unfurl_url, undefined);

  const serialized = JSON.stringify(calls);
  assert.ok(!serialized.includes(docPageId), "Slack payloads must never expose document_id");
  assert.doesNotMatch(serialized, /must-not-leak/);
});

test("unfurls read stored preview records; a lookup that fails is retried, never sent without its image", async () => {
  const projectId = `prj_${id}`;
  const objects = new Map();
  const bucket = {
    get: async (key) => (objects.has(key) ? { text: async () => objects.get(key) } : null),
    put: async (key, value) => void objects.set(key, value),
    delete: async (key) => void objects.delete(key),
  };
  const record = (age) =>
    JSON.stringify({
      revision: 3,
      title: "Stored",
      description: "From the record",
      author: "",
      asset_id: "a".repeat(64),
      mime_type: "image/png",
      published_at: "2026-11-14T12:00:00Z",
      checked_at: Date.now() - age,
    });
  const down = { getByName: () => ({ fetch: async () => new Response(null, { status: 500 }) }) };
  const stored = { ...env, PAGES_ASSETS: bucket, PAGES: down, PROJECTS: down, CATALOGS: down };
  const calls = [];
  const send = async (url, options) => {
    calls.push(JSON.parse(options.body));
    return Response.json({ ok: true });
  };
  const share = async (url, options = {}) =>
    handleSlackPreview(
      await signed({
        type: "event_callback",
        team_id: "T_TEST",
        event: { type: "link_shared", channel: "C_TEST", message_ts: "1.2", links: [{ url }] },
      }),
      stored,
      { send, ...options },
    );
  const image = () => calls.at(-1).metadata.entities[0].entity_payload.fields.preview?.image_url;

  // Fresh records answer with every host down.
  objects.set(`public-previews/p/${id}`, record(0));
  objects.set(
    `public-previews/project/${projectId}`,
    JSON.stringify({ page_id: id, checked_at: Date.now() }),
  );
  await share(`${origin}/p/${id}`);
  assert.equal(image(), `${origin}/p/${id}/preview.png?v=3`);
  await share(`${origin}/project/${projectId}`);
  assert.equal(image(), `${origin}/project/${projectId}/preview.png?v=3`);
  assert.equal(calls.at(-1).metadata.entities[0].entity_payload.attributes.title.text, "Stored");
  assert.ok(!JSON.stringify(calls).includes("a".repeat(64)));

  // An old record answers at once; its check is held behind the reply.
  objects.set(`public-previews/p/${id}`, record(60_000));
  const held = [];
  await share(`${origin}/p/${id}`, { background: (work) => held.push(work) });
  assert.equal(image(), `${origin}/p/${id}/preview.png?v=3`);
  // The lookup itself is held, and so is the check it started.
  assert.equal(held.length, 2);
  await Promise.all(held);

  // No record and no answer: Slack retries. A card without the image is not sent.
  objects.delete(`public-previews/p/${id}`);
  const sent = calls.length;
  await assert.rejects(share(`${origin}/p/${id}`), { status: 503 });
  await assert.rejects(share(`${origin}/project/${projectId}`), { status: 503 });
  objects.delete(`public-previews/project/${projectId}`);
  await assert.rejects(share(`${origin}/project/${projectId}`));
  assert.equal(calls.length, sent);

  // A link that fails does not hold back one that answers. The error still
  // asks Slack to send the event again.
  objects.set(`public-previews/p/${id}`, record(0));
  const mixed = await signed({
    type: "event_callback",
    team_id: "T_TEST",
    event: {
      type: "link_shared",
      channel: "C_TEST",
      message_ts: "1.2",
      links: [{ url: `${origin}/project/${projectId}` }, { url: `${origin}/p/${id}` }],
    },
  });
  await assert.rejects(handleSlackPreview(mixed, stored, { send }), { status: 503 });
  assert.equal(calls.length, sent + 1);
  assert.equal(calls.at(-1).metadata.entities.length, 1);
  assert.equal(image(), `${origin}/p/${id}/preview.png?v=3`);

  // A lookup that outlasts its budget is an error, but its work is held, so
  // the pointer is stored and the next delivery reads it.
  const slow = {
    getByName: () => ({
      fetch: async () => {
        await new Promise((done) => setTimeout(done, 900));
        return Response.json({ owner: "owner-1", page_id: id });
      },
    }),
  };
  const ok = { getByName: () => ({ fetch: async () => Response.json({ ok: true }) }) };
  Object.assign(stored, { PROJECTS: slow, CATALOGS: ok, PAGES: ok });
  const late = [];
  const background = (work) => late.push(work);
  await assert.rejects(share(`${origin}/project/${projectId}`, { background }), {
    message: "Preview check timed out",
  });
  await Promise.all(late);
  assert.equal(JSON.parse(objects.get(`public-previews/project/${projectId}`)).page_id, id);
  Object.assign(stored, { PROJECTS: down, CATALOGS: down, PAGES: down });
  await share(`${origin}/project/${projectId}`, { background });
  assert.equal(image(), `${origin}/project/${projectId}/preview.png?v=3`);
});
