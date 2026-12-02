// @ts-check
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";

/** @param {unknown} value
 * @returns {value is Record<string, unknown>} */
function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** @param {unknown} value */
export function record(value) {
  assert.ok(isRecord(value), "Expected a tool result object");
  return value;
}

/** @param {import("@playwright/test").Page} page
 * @param {string} origin */
export async function localClient(page, origin) {
  const login = await page.request.get(origin + "/api/auth/login", { maxRedirects: 0 });
  await page.goto(login.headers().location);
  const callback = origin + "/oauth/test/callback";
  const verifier = randomBytes(32).toString("base64url");
  const state = crypto.randomUUID();
  const oauth = { client_id: "pages-local-e2e", redirect_uri: callback, resource: origin + "/mcp" };
  await page.goto(
    origin +
      "/oauth/authorize?" +
      new URLSearchParams({
        ...oauth,
        response_type: "code",
        code_challenge_method: "S256",
        code_challenge: createHash("sha256").update(verifier).digest("base64url"),
        scope: "pages:read pages:write",
        state,
      }),
  );
  await page.getByRole("button", { name: "Allow access" }).click();
  await page.getByRole("link", { name: /^Return to / }).click();
  await page.waitForURL((url) => url.pathname === "/oauth/test/callback");
  const returned = new URL(page.url()).searchParams;
  assert.equal(returned.get("state"), state);
  const code = returned.get("code");
  assert.ok(code, "Local OAuth callback needs a code");
  const response = await page.request.post(origin + "/oauth/token", {
    form: {
      ...oauth,
      grant_type: "authorization_code",
      code,
      code_verifier: verifier,
    },
  });
  assert.ok(response.ok(), "Local OAuth code exchange failed");
  const token = (await response.json()).access_token;
  const client = new Client({ name: "Local Pages trial", version: "1" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(origin + "/mcp"), {
      requestInit: { headers: { Authorization: `Bearer ${token}` } },
    }),
  );
  /** @param {string} name
   * @param {Record<string,unknown>} args */
  async function tool(name, args) {
    const result = await client.callTool({ name, arguments: args });
    const first = result.content?.[0];
    const text = first?.type === "text" ? first.text : undefined;
    assert.ok(!result.isError, text);
    if (result.structuredContent) return record(result.structuredContent);
    assert.ok(text, "Expected a JSON tool result");
    return record(JSON.parse(text));
  }
  return { client, tool };
}

/** @param {Awaited<ReturnType<typeof localClient>>["tool"]} tool
 * @param {string} page_id */
export function pageEdits(tool, page_id) {
  /** @param {Record<string,unknown>[]} operations */
  async function edit(operations) {
    const { revision } = await tool("read_page", { page_id });
    return tool("edit_page", { page_id, revision, operations, nonce: crypto.randomUUID() });
  }
  /** @param {string} source_id
   * @param {string} name
   * @param {Uint8Array} bytes
   * @param {string} content_type
   * @param {string|null} [source_revision] */
  async function source(source_id, name, bytes, content_type, source_revision = null) {
    const cap = await tool("create_page_asset_upload", {
      page_id,
      content_type,
      size: bytes.length,
    });
    assert.ok(typeof cap.upload_url === "string");
    const headers = new Headers();
    for (const [name, value] of Object.entries(record(cap.headers))) {
      assert.ok(typeof value === "string");
      headers.set(name, value);
    }
    const uploaded = await fetch(cap.upload_url, {
      method: "POST",
      headers,
      body: new Uint8Array(bytes),
    });
    assert.ok(uploaded.ok, await uploaded.clone().text());
    const { asset_id } = record(await uploaded.json());
    assert.ok(typeof asset_id === "string");
    await edit([{ op: "set_source", source_id, name, asset_id, source_revision }]);
    return asset_id;
  }
  return { edit, source };
}
