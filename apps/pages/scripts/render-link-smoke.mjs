// Render links on a real local host (worker/render-links.ts,
// docs/adr/pages-render-links.md). The owner's agent mints a link over MCP.
// A browser with no cookies spends it from page script on a same-origin page
// that never reads the fragment, gets the scoped cookie, reads connect, and
// holds the sync socket open. The link spends once, a signed-in route stays
// shut to the render cookie, and the open socket names no peer profile.
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import * as A from "@automerge/automerge";
import { BUILD_FORMATS } from "../model/document-types.ts";
import { BUILD_FEATURES } from "../model/schema-features.ts";
import { hostTreeOf } from "../sync/host-handle.ts";
import { decodeFrame, encodeFrame } from "../sync/wire.ts";
import {
  createMcpClient,
  createStepLogger,
  launchSmokeBrowser,
  signIn as signInLocal,
  smokeEnv,
  tool,
} from "./smoke-harness.ts";

const { origin, output, keys } = await smokeEnv({
  defaultOutput: "/tmp/pages-render-link",
  requireKeys: true,
  keyHint: "Run through local-sharing-e2e.mjs --render-link for fixture API keys",
});
const report = { completed: [], errors: [] };
const complete = createStepLogger("Render link E2E", report);
const browser = await launchSmokeBrowser({ isolateNetwork: true });
const callMcp = createMcpClient({ origin, keys, driver: "Render link E2E agent" });
const COOKIE = "__Secure-pages_render";

let owner, reader;
try {
  owner = await signInLocal(browser, origin, "dev@localhost", {
    onError: (error) => report.errors.push(`owner: ${error.stack}`),
  });
  const created = await tool(owner, "create_page", {
    title: "Rendered by link",
    markdown: "Text a render link reads.",
    nonce: crypto.randomUUID(),
  });
  assert.equal(created.status, 200, JSON.stringify(created.body));
  const pageId = created.body.page_id;
  // A browser session can't mint; the owner's agent, with an API key, can.
  const refused = await tool(owner, "read_page", { page_id: pageId, render: "link" });
  assert.equal(refused.status, 403, JSON.stringify(refused.body));
  assert.equal(refused.body.code, "access_denied");
  const minted = await callMcp("owner", "read_page", { page_id: pageId, render: "link" });
  assert.equal(minted.isError, false, JSON.stringify(minted.body));
  assert.deepEqual(Object.keys(minted.body).sort(), ["expires_at", "kind", "page_id", "url"]);
  assert.equal(minted.body.kind, "render_link");
  assert.equal(minted.body.page_id, pageId);
  const url = new URL(minted.body.url);
  assert.equal(url.origin, origin);
  assert.equal(url.pathname, `/render/${pageId}`);
  assert.equal(url.search, "");
  assert.match(url.hash, /^#t=pr1\.[A-Za-z0-9_.-]+$/);
  const token = url.hash.slice("#t=".length);
  assert.ok(Date.parse(minted.body.expires_at) > Date.now());
  complete("The owner's agent minted a render link; the owner's browser session could not");

  // A browser with no cookies, on a same-origin page that never reads the
  // fragment. The link's own URL is never opened.
  const context = await browser.newContext();
  reader = await context.newPage();
  reader.on("pageerror", (error) => report.errors.push(`reader: ${error.stack}`));
  await reader.goto(`${origin}/llms.txt`);
  assert.deepEqual(await context.cookies(), []);
  const exchanged = await reader.evaluate(
    async ({ pageId, token, cookie }) => {
      const response = await fetch(`/render/${pageId}/session`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ token }),
      });
      return {
        status: response.status,
        body: await response.json(),
        visible: document.cookie.includes(cookie),
      };
    },
    { pageId, token, cookie: COOKIE },
  );
  assert.equal(exchanged.status, 200, JSON.stringify(exchanged.body));
  assert.equal(exchanged.body.page_id, pageId);
  assert.equal(exchanged.visible, false, "page script can't read the render cookie");
  const jar = await context.cookies();
  assert.equal(jar.length, 1, JSON.stringify(jar.map(({ value, ...rest }) => rest)));
  const [cookie] = jar;
  assert.equal(cookie.name, COOKIE);
  assert.equal(cookie.path, `/render/${pageId}/`);
  assert.equal(cookie.secure, true);
  assert.equal(cookie.httpOnly, true);
  assert.equal(cookie.sameSite, "Strict");
  assert.match(cookie.value, /^prs1\./);
  complete("The exchange set one HttpOnly, Secure, Strict cookie scoped to the Page's render path");

  const connected = await reader.evaluate(async (pageId) => {
    const response = await fetch(`/render/${pageId}/connect`);
    return { status: response.status, body: await response.json() };
  }, pageId);
  assert.equal(connected.status, 200, JSON.stringify(connected.body));
  const documentId = connected.body.documentId;
  assert.equal(typeof documentId, "string");
  // The Page document under `documents.page`, and no comments document under
  // either name a member's /api/connect uses for it.
  assert.equal(connected.body.documents?.page?.id, documentId, JSON.stringify(connected.body));
  assert.equal(connected.body.documents.comments, undefined);
  assert.equal(connected.body.commentsDocumentId, undefined);
  assert.equal(connected.body.identity, undefined);
  assert.equal(connected.body.canWrite, false);
  complete("Connect named the Page document, no comments document and no identity");

  // The sync socket opens on the cookie alone and answers a sync round trip.
  const query = new URLSearchParams({
    sync: "automerge",
    formats: BUILD_FORMATS,
    schema_features: BUILD_FEATURES.join(","),
  }).toString();
  const opened = await reader.evaluate(
    async ({ pageId, query }) => {
      const socket = new WebSocket(
        `${location.origin.replace(/^http/, "ws")}/render/${pageId}/sync?${query}`,
      );
      socket.binaryType = "arraybuffer";
      globalThis.renderFrames = [];
      socket.addEventListener("message", (event) =>
        globalThis.renderFrames.push([...new Uint8Array(event.data)]),
      );
      const state = await new Promise((resolve) => {
        socket.addEventListener("open", () => resolve("open"), { once: true });
        socket.addEventListener(
          "close",
          (event) => resolve(`closed ${event.code} ${event.reason}`),
          {
            once: true,
          },
        );
      });
      if (state === "open") globalThis.renderSocket = socket;
      return state;
    },
    { pageId, query },
  );
  assert.equal(opened, "open");
  // One sync frame for the Page document, from an empty replica, encoded
  // with the repository's own wire codec.
  const tree = hostTreeOf(documentId);
  const [, message] = A.generateSyncMessage(A.init(), A.initSyncState());
  const request = encodeFrame({ t: "sync", doc: tree, m: message, r: 1 });
  await reader.evaluate(
    (bytes) => globalThis.renderSocket.send(new Uint8Array(bytes)),
    [...request],
  );
  const SYNC_REPLY_MS = 10_000;
  const deadline = Date.now() + SYNC_REPLY_MS;
  let reply = null;
  for (let seen = 0; !reply; ) {
    assert.ok(
      Date.now() < deadline,
      `No sync answer for the Page document within ${SYNC_REPLY_MS} ms`,
    );
    const frames = await reader.evaluate(() => globalThis.renderFrames);
    for (const bytes of frames.slice(seen)) {
      const frame = decodeFrame(new Uint8Array(bytes));
      if (frame?.t === "sync" && frame.doc === tree && frame.has === true) reply = frame;
    }
    seen = frames.length;
    if (!reply) await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.equal(reply.doc, tree);
  assert.ok(Array.isArray(reply.heads) && reply.heads.length > 0, JSON.stringify(reply.heads));
  assert.equal(
    await reader.evaluate(() => globalThis.renderSocket.readyState === WebSocket.OPEN),
    true,
  );
  complete("The render sync socket opened on the cookie and answered a sync frame with heads");

  // The render cookie opens no signed-in route.
  const api = await reader.evaluate(async (pageId) => {
    const response = await fetch(`/api/connect?page=${pageId}`);
    return response.status;
  }, pageId);
  assert.ok([401, 403, 404].includes(api), `signed-in connect refused: ${api}`);
  const again = await reader.evaluate(
    async ({ pageId, token }) => {
      const response = await fetch(`/render/${pageId}/session`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ token }),
      });
      return { status: response.status, body: await response.json() };
    },
    { pageId, token },
  );
  assert.equal(again.status, 409, JSON.stringify(again.body));
  assert.equal(again.body.code, "render_link_used");
  complete(`The render cookie opened no /api/connect (${api}); the link spent once`);

  // While the render socket is open, the owner's discovery lists no peer
  // profile for it. The owner has no socket of their own on the Page.
  const discovered = await owner.evaluate(async (pageId) => {
    const response = await fetch(`/api/connect?page=${pageId}`);
    return { status: response.status, body: await response.json() };
  }, pageId);
  assert.equal(discovered.status, 200, JSON.stringify(discovered.body));
  // Only the host's own profile: no reader socket, the render one included.
  const profiles = discovered.body.peerProfiles;
  assert.ok(profiles && typeof profiles === "object", JSON.stringify(discovered.body));
  const peers = Object.values(profiles);
  assert.ok(
    peers.some((profile) => profile.principal === "service:pages"),
    `the host's own profile: ${JSON.stringify(profiles)}`,
  );
  assert.deepEqual(
    peers.filter((profile) => profile.principal !== "service:pages"),
    [],
    JSON.stringify(discovered.body.peerProfiles),
  );
  assert.equal(
    await reader.evaluate(() => globalThis.renderSocket.readyState === WebSocket.OPEN),
    true,
  );
  complete("The owner's connect listed no peer profile for the open render socket");
  assert.deepEqual(report.errors, []);
} catch (error) {
  report.failure = error.stack ?? String(error);
  report.errors.push(error.message);
  for (const [name, page] of [
    ["owner", owner],
    ["reader", reader],
  ])
    if (page)
      await page.screenshot({ path: path.join(output, `failure-${name}.png`) }).catch(() => {});
  throw error;
} finally {
  await browser.close();
  report.cleaned = true;
  await writeFile(path.join(output, "report.json"), JSON.stringify(report, null, 2));
}
