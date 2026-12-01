// @ts-check
// Shared Playwright + local-OIDC + JSON-RPC MCP + celld IPC helpers for
// local-sharing-e2e smoke scripts.
import assert from "node:assert/strict";
import { mkdir, readFile } from "node:fs/promises";
import { chromium, expect } from "@playwright/test";

export const LOCAL_ONLY_BROWSER_ARGS = Object.freeze([
  "--no-proxy-server",
  "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1",
]);

/**
 * Parse and validate `PAGES_ORIGIN`, `PAGES_SCREENSHOTS`, and optional
 * `PAGES_E2E_KEY_FILE` for a local smoke script.
 *
 * @param {{
 *   defaultOrigin?: string,
 *   defaultOutput?: string,
 *   requireOrigin?: boolean,
 *   requireKeys?: boolean,
 *   keyHint?: string,
 * }} [options]
 * @returns {Promise<{ origin: string, output: string, keys: Record<string, string> | null }>}
 */
export async function smokeEnv({
  defaultOrigin = "http://localhost:9894",
  defaultOutput,
  requireOrigin = false,
  requireKeys = false,
  keyHint = "Run through local-sharing-e2e.mjs for fixture API keys",
} = {}) {
  const origin = requireOrigin
    ? process.env.PAGES_ORIGIN
    : process.env.PAGES_ORIGIN || defaultOrigin;
  assert.ok(origin, "PAGES_ORIGIN must be set");
  const parsed = new URL(origin);
  assert.equal(parsed.origin, origin);
  assert.equal(parsed.hostname, "localhost");
  assert.equal(parsed.protocol, "http:");

  const output = process.env.PAGES_SCREENSHOTS || defaultOutput;
  assert.ok(output, "PAGES_SCREENSHOTS must be set");
  await mkdir(output, { recursive: true });

  const keyFile = process.env.PAGES_E2E_KEY_FILE;
  if (requireKeys) assert.ok(keyFile, keyHint);
  const keys = keyFile ? JSON.parse(await readFile(keyFile, "utf8")) : null;

  return { origin, output, keys };
}

/**
 * Launch headless Chromium, optionally pinning DNS to loopback only so a missed
 * route can never reach the public network.
 *
 * @param {{ isolateNetwork?: boolean }} [options]
 */
export function launchSmokeBrowser({ isolateNetwork = false } = {}) {
  return chromium.launch({
    headless: true,
    ...(isolateNetwork ? { args: [...LOCAL_ONLY_BROWSER_ARGS] } : {}),
  });
}

/**
 * Issue a same-origin JSON request from inside a signed-in browser tab.
 *
 * @param {import("@playwright/test").Page} page
 * @param {string} urlPath
 * @param {unknown} [body]
 * @param {{ headers?: Record<string, string> }} [options]
 * @returns {Promise<{ status: number, body: any }>}
 */
export async function api(page, urlPath, body, { headers = {} } = {}) {
  return page.evaluate(
    async ({ path, body: payload, headers: extra }) => {
      const response = await fetch(path, {
        method: payload === undefined ? "GET" : "POST",
        headers: { "Content-Type": "application/json", ...extra },
        ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
      });
      return { status: response.status, body: await response.json() };
    },
    { path: urlPath, body, headers },
  );
}

/**
 * Invoke one `/api/tools` operation with a signed-in browser tab's session.
 *
 * @param {import("@playwright/test").Page} page
 * @param {string} operation
 * @param {Record<string, unknown>} [args]
 */
export function tool(page, operation, args = {}) {
  return api(page, "/api/tools", { operation, arguments: args });
}

/**
 * Create a JSON-RPC `tools/call` caller over `POST ${origin}/mcp` using the
 * local fixture API keys.
 *
 * @param {{
 *   origin: string,
 *   keys: Record<string, string> | null,
 *   driver?: string,
 *   timeout?: number,
 * }} options
 */
export function createMcpClient({ origin, keys, driver = "E2E agent", timeout = 30000 }) {
  /**
   * @param {string} who
   * @param {string} operation
   * @param {Record<string, unknown>} [args]
   * @returns {Promise<{ isError: boolean, body: any }>}
   */
  return async function mcp(who, operation, args = {}) {
    assert.ok(keys?.[who], `Missing fixture API key for ${who}`);
    const response = await fetch(`${origin}/mcp`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${keys[who]}`,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "X-Pages-Driver": driver,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: crypto.randomUUID(),
        method: "tools/call",
        params: { name: operation, arguments: args },
      }),
      signal: AbortSignal.timeout(timeout),
    });
    const parsed = await response.json();
    assert.equal(response.status, 200, JSON.stringify(parsed));
    const result = parsed.result;
    return {
      isError: result?.isError === true,
      body: JSON.parse(result.content[0].text),
    };
  };
}

/**
 * Sign a fresh browser context into the local OIDC issuer as `email` and wait
 * until the Pages library shell is ready.
 *
 * @param {import("@playwright/test").Browser} browser
 * @param {string} origin
 * @param {string} email
 * @param {{
 *   viewport?: { width: number, height: number } | null,
 *   contextOptions?: import("@playwright/test").BrowserContextOptions,
 *   initScripts?: Array<(...args: any[]) => unknown>,
 *   onPage?: (page: import("@playwright/test").Page) => void,
 *   onError?: (error: Error) => void,
 *   acceptDialogs?: boolean,
 *   timeout?: number,
 * }} [options]
 */
export async function signIn(
  browser,
  origin,
  email,
  {
    viewport = { width: 1280, height: 900 },
    contextOptions = {},
    initScripts = [],
    onPage,
    onError,
    acceptDialogs = false,
    timeout = 60000,
  } = {},
) {
  const context = await browser.newContext({
    ...(viewport ? { viewport } : {}),
    ...contextOptions,
  });
  for (const script of initScripts) await context.addInitScript(script);
  const page = await context.newPage();
  if (onError) page.on("pageerror", onError);
  if (acceptDialogs) page.on("dialog", (dialog) => dialog.accept());
  if (onPage) onPage(page);
  const begin = await context.request.get(`${origin}/api/auth/login`, { maxRedirects: 0 });
  assert.equal(begin.status(), 302);
  const authorize = new URL(begin.headers().location);
  authorize.searchParams.set("login_hint", email);
  await page.goto(authorize.href, { waitUntil: "domcontentloaded", timeout });
  await expect(page.getByRole("button", { name: /, switch page$/ })).toBeVisible({ timeout });
  return page;
}

/**
 * Ask the parent `local-sharing-e2e.mjs` harness to restart `celld` over IPC,
 * optionally swapping build id or `.dev.vars` overrides.
 *
 * @param {{ build?: string, vars?: Record<string, string> }} [payload]
 * @returns {Promise<void>}
 */
export function restartCelld(payload = {}) {
  assert.equal(typeof process.send, "function", "restartCelld requires local-sharing-e2e IPC");
  return new Promise((resolve, reject) => {
    /** @param {any} message */
    const listener = (message) => {
      if (message?.type === "celld-restarted") resolve();
      else if (message?.type === "celld-restart-failed") reject(new Error(message.message));
      else return;
      process.off("message", listener);
    };
    process.on("message", listener);
    process.send?.({ type: "restart-celld", ...payload });
  });
}

/**
 * Create a step logger that pushes step names onto `report.completed` and
 * prints `[prefix] name`.
 *
 * @param {string} prefix
 * @param {{ completed: string[] }} report
 */
export function createStepLogger(prefix, report) {
  /** @param {string} name */
  return (name) => {
    report.completed.push(name);
    console.log(`[${prefix}] ${name}`);
  };
}
