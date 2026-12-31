// Two local Pages servers in one browser. They share a hostname, and cookies
// ignore the port, so each must keep its session under a name of its own.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { CookieJar } from "jsdom";
import worker from "./index.ts";

class SqliteD1 {
  sqlite = new DatabaseSync(":memory:");
  prepare(sql) {
    const build = (values = []) => ({
      bind: (...next) => build(next),
      first: async () => this.sqlite.prepare(sql).get(...values) ?? null,
      all: async () => ({ success: true, results: this.sqlite.prepare(sql).all(...values) }),
      run: async () => ({
        success: true,
        meta: { changes: Number(this.sqlite.prepare(sql).run(...values).changes) },
      }),
    });
    return build();
  }
  async batch(statements) {
    const results = [];
    for (const statement of statements) results.push(await statement.all());
    return results;
  }
}

/** A Pages worker on its own port with the variables scripts/dev.mjs sets. */
async function localServer(t) {
  let env;
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const response = await worker.fetch(
      new Request(new URL(req.url, env.NOTEBOOK_CLOUD_PUBLIC_ORIGIN), {
        method: req.method,
        headers: req.headers,
        ...(chunks.length ? { body: Buffer.concat(chunks) } : {}),
      }),
      env,
      { waitUntil() {} },
    );
    res.writeHead(response.status, [...response.headers].flat());
    res.end(Buffer.from(await response.arrayBuffer()));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const db = new SqliteD1();
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    db.sqlite.close();
  });
  env = {
    DB: db,
    NOTEBOOK_CLOUD_APP_SESSION_SECRET: `local-server-${origin}-`.repeat(3),
    NOTEBOOK_CLOUD_LOCAL_OIDC: "true",
    NOTEBOOK_CLOUD_OIDC_FLOW: "server",
    NOTEBOOK_CLOUD_PUBLIC_ORIGIN: origin,
    NOTEBOOK_CLOUD_OIDC_ISSUER: `${origin}/dev/oidc`,
    NOTEBOOK_CLOUD_OIDC_CLIENT_ID: "pages-next-local",
    NOTEBOOK_CLOUD_OIDC_AUDIENCE: "pages-next-local",
    NOTEBOOK_CLOUD_OIDC_PRINCIPAL_NAMESPACE: "pages-next-local",
  };
  return origin;
}

/** One browser: its jar keeps cookies by hostname, whatever the port. */
function browser() {
  const jar = new CookieJar();
  // A browser takes Secure cookies from a loopback origin; the jar wants https.
  const site = (url) => String(url).replace("http:", "https:");
  const visit = async (url, init = {}) => {
    const response = await fetch(url, {
      ...init,
      redirect: "manual",
      headers: { ...init.headers, cookie: jar.getCookieStringSync(site(url)) },
    });
    for (const value of response.headers.getSetCookie()) jar.setCookieSync(value, site(url));
    const location = response.headers.get("location");
    return location ? visit(new URL(location, url)) : response;
  };
  return {
    signIn: async (origin) => {
      const landed = await visit(`${origin}/api/auth/login?return_to=%2Fwhoami`);
      assert.equal(landed.status, 200, await landed.text());
    },
    signOut: (origin) =>
      visit(`${origin}/api/auth/logout`, { method: "POST", headers: { origin } }),
    // The route a Page polls. It clears the cookie of a session it can't find.
    signedIn: async (origin) => {
      const response = await visit(`${origin}/api/auth/session`);
      assert.equal(response.status, 200);
      return (await response.json()).identity !== null;
    },
  };
}

test("two local servers keep their own sign-ins in one browser", async (t) => {
  t.mock.method(console, "info", () => {});
  const [first, second] = [await localServer(t), await localServer(t)];
  const { signIn, signOut, signedIn } = browser();

  await signIn(first);
  assert.equal(await signedIn(second), false);
  assert.equal(await signedIn(first), true, "opening the second server leaves the first signed in");

  await signIn(second);
  assert.equal(await signedIn(first), true, "signing in to the second leaves the first signed in");
  assert.equal(await signedIn(second), true);

  await signOut(second);
  assert.equal(await signedIn(second), false);
  assert.equal(await signedIn(first), true, "signing out of the second leaves the first signed in");
});
