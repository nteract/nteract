import test from "node:test";
import assert from "node:assert/strict";
import { outputFrameAssets } from "./output-frame-config.ts";
import { libraryOrigin, outputFrameUrl } from "../shared/output-frame-config.ts";
import { OUTPUT_FRAME_URL } from "../shared/output-view.ts";
import { VIEWER_CSP } from "../scripts/viewer-chunks.mjs";
import worker from "./index.ts";

const origin = "https://pages.example";
const frame = "https://widgets.example/frame/v2/";
const html = "<html><head><title>Pages</title></head><body></body></html>";
const asset = () =>
  new Response(html, {
    headers: {
      "content-type": "text/html",
      "content-security-policy": VIEWER_CSP,
      etag: '"old"',
      "content-length": String(html.length),
    },
  });

test("source audio previews allow blob media without allowing blob scripts", () => {
  const directives = Object.fromEntries(
    VIEWER_CSP.split(";").map((directive) => {
      const [name, ...sources] = directive.trim().split(/\s+/);
      return [name, sources];
    }),
  );
  assert.deepEqual(directives["media-src"], ["'self'", "blob:"]);
  assert.equal(directives["script-src"].includes("blob:"), false);
});

test("runtime iframe URLs refuse credentials, opaque URLs, same-origin endpoints and ambient parameters", () => {
  for (const value of [
    "/frame/",
    "http://widgets.example/",
    "data:text/html,x",
    "https://u:p@widgets.example/",
    `${origin}/frame/`,
    `${frame}?token=x`,
    `${frame}#nonce`,
  ])
    assert.throws(() => outputFrameUrl(value, origin), /PAGES_OUTPUT_FRAME_URL/);
  assert.equal(outputFrameUrl(frame, origin), frame);
});

test("local celld can use a separate loopback hostname for its catalog frame", () => {
  const output = "http://127.0.0.1:9446/frame/v2/";
  assert.equal(outputFrameUrl(output, "http://localhost:9916"), output);
  for (const page of [origin, "http://127.0.0.1:9916", "https://localhost"]) {
    assert.throws(() => outputFrameUrl(output, page), /PAGES_OUTPUT_FRAME_URL/);
  }
});

test("a configured shell delivers one URL and matching CSP without stale validators", async () => {
  let inbound;
  const assets = outputFrameAssets(
    {
      fetch: async (request) => {
        inbound = request;
        return asset();
      },
    },
    frame,
    origin,
  );
  const response = await assets.fetch(
    new Request(origin, { headers: { "if-none-match": '"old"', range: "bytes=0-9" } }),
  );
  assert.equal(inbound.headers.has("if-none-match"), false);
  assert.equal(inbound.headers.has("range"), false);
  assert.match(
    await response.text(),
    /name="pages-output-frame-url" content="https:\/\/widgets.example\/frame\/v2\/"/,
  );
  assert.equal(
    response.headers.get("content-security-policy"),
    VIEWER_CSP.replace("https://pages.kilousercontent.com", "https://widgets.example"),
  );
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal(response.headers.get("etag"), null);
  assert.equal(response.headers.get("content-length"), null);
  const head = await assets.fetch(new Request(origin, { method: "HEAD" }));
  assert.equal(await head.text(), "");
  assert.equal(
    head.headers.get("content-security-policy"),
    response.headers.get("content-security-policy"),
  );
});

test("configuration preserves hashed assets and the unset default", async () => {
  const response = new Response("js", { headers: { etag: '"hash"' } });
  const base = { fetch: async () => response };
  assert.equal(outputFrameAssets(base, undefined, origin), base);
  assert.equal(
    await outputFrameAssets(base, frame, origin).fetch(new Request(`${origin}/chunk-1234.js`)),
    response,
  );
});

test("gateway applies runtime frame configuration to root, bare and slugged Page shells", async (t) => {
  for (const level of ["log", "info", "warn", "error"]) t.mock.method(console, level, () => {});
  const env = {
    NOTEBOOK_CLOUD_PUBLIC_ORIGIN: origin,
    PAGES_OUTPUT_FRAME_URL: frame,
    ASSETS: { fetch: async () => asset() },
    PAGES: { getByName: () => ({ fetch: async () => Response.json(null) }) },
  };
  for (const path of [
    "/",
    "/p/1a160b47-6df1-4983-81eb-489ca5a26812",
    "/p/1a160b47-6df1-4983-81eb-489ca5a26812/Some-Page",
  ]) {
    const response = await worker.fetch(new Request(origin + path), env);
    assert.equal(response.status, 200, path);
    const body = await response.text();
    assert.match(body, /pages-output-frame-url/, path);
    assert.match(
      response.headers.get("content-security-policy"),
      /frame-src https:\/\/widgets.example/,
      path,
    );
  }
});

test("only opted-in viewer shells admit the Cloudflare Web Analytics beacon", async () => {
  const beacon = "https://static.cloudflareinsights.com/beacon.min.js";
  for (const setting of [undefined, "0", "1"]) {
    const shell = await worker.fetch(new Request(origin + "/pages"), {
      NOTEBOOK_CLOUD_PUBLIC_ORIGIN: origin,
      PAGES_CLOUDFLARE_WEB_ANALYTICS: setting,
      ASSETS: { fetch: async () => asset() },
    });
    const expected =
      setting === "1"
        ? VIEWER_CSP.replace("'wasm-unsafe-eval';", `'wasm-unsafe-eval' ${beacon} ${beacon}/;`)
        : VIEWER_CSP;
    assert.equal(shell.headers.get("content-security-policy"), expected);
  }
  assert.ok(!VIEWER_CSP.includes("cloudflareinsights.com"));
});

test("a local authsu issuer can serve profile images only under img-src", async () => {
  const origin = "http://localhost:9894";
  const issuer = "http://127.0.0.1:8788";
  const env = {
    NOTEBOOK_CLOUD_PUBLIC_ORIGIN: origin,
    NOTEBOOK_CLOUD_LOCAL_OIDC: "true",
    PAGES_AUTHSU_URL: issuer,
    ASSETS: { fetch: async () => asset() },
  };
  const shell = await worker.fetch(new Request(origin + "/pages"), env);
  assert.equal(
    shell.headers.get("content-security-policy"),
    VIEWER_CSP.replace("https: data:;", `https: data: ${issuer};`),
  );
});

test("PAGES_LIBRARY_ORIGIN is a bare HTTPS origin", () => {
  for (const value of ["https://libraries.example", "https://libraries.example/"])
    assert.equal(libraryOrigin(value), "https://libraries.example");
  for (const value of [
    "libraries.example",
    "http://libraries.example",
    "http://127.0.0.1:9447",
    "https://libraries.example/catalog/",
    "https://u:p@libraries.example",
    "https://libraries.example?x=1",
    "https://libraries.example#x",
    "https://LIBRARIES.example",
  ])
    assert.throws(() => libraryOrigin(value), /PAGES_LIBRARY_ORIGIN/, value);
});

test("a shell with a library origin names it and lets the viewer read its manifests", async () => {
  const tailnet = "https://pages.tailnet.example:8443";
  const library = "https://libraries.example";
  const response = await outputFrameAssets(
    { fetch: async () => asset() },
    undefined,
    tailnet,
    library,
  ).fetch(new Request(tailnet + "/"));
  const body = await response.text();
  assert.match(body, /name="pages-library-origin" content="https:\/\/libraries.example"/);
  // Without a frame URL the shell keeps the default frame.
  assert.ok(body.includes(`name="pages-output-frame-url" content="${OUTPUT_FRAME_URL}"`));
  assert.equal(
    response.headers.get("content-security-policy"),
    VIEWER_CSP.replace("connect-src 'self'", `connect-src 'self' ${library}`),
  );
  // A frame URL alone names no library origin and reads only its own origin.
  const plain = await outputFrameAssets({ fetch: async () => asset() }, frame, origin).fetch(
    new Request(origin),
  );
  assert.doesNotMatch(await plain.text(), /pages-library-origin/);
  assert.match(plain.headers.get("content-security-policy"), /connect-src 'self';/);
});

test("gateway applies PAGES_LIBRARY_ORIGIN to Page shells and refuses a malformed one", async (t) => {
  for (const level of ["log", "info", "warn", "error"]) t.mock.method(console, level, () => {});
  const env = {
    NOTEBOOK_CLOUD_PUBLIC_ORIGIN: origin,
    PAGES_LIBRARY_ORIGIN: "https://libraries.example",
    ASSETS: { fetch: async () => asset() },
    PAGES: { getByName: () => ({ fetch: async () => Response.json(null) }) },
  };
  const path = "/p/1a160b47-6df1-4983-81eb-489ca5a26812";
  const named = await worker.fetch(new Request(origin + path), env);
  assert.equal(named.status, 200);
  assert.match(await named.text(), /pages-library-origin/);
  assert.match(
    named.headers.get("content-security-policy"),
    /connect-src 'self' https:\/\/libraries.example;/,
  );
  const malformed = await worker.fetch(new Request(origin + path), {
    ...env,
    PAGES_LIBRARY_ORIGIN: "https://libraries.example/catalog/",
  });
  assert.equal(malformed.status, 500);
});

test("non-reading asset requests retain their method and body", async () => {
  let inbound;
  const denied = new Response("Use GET", { status: 405 });
  const assets = outputFrameAssets(
    {
      fetch: async (request) => {
        inbound = request;
        return denied;
      },
    },
    frame,
    origin,
  );
  const request = new Request(origin, { method: "POST", body: "unchanged" });
  assert.equal(await assets.fetch(request), denied);
  assert.equal(inbound, request);
  assert.equal(await inbound.text(), "unchanged");
});

test("a host without asset headers still gets the complete viewer CSP", async () => {
  const assets = outputFrameAssets(
    { fetch: async () => new Response(html, { headers: { "content-type": "text/html" } }) },
    frame,
    origin,
  );
  const response = await assets.fetch(new Request(origin));
  assert.equal(
    response.headers.get("content-security-policy"),
    VIEWER_CSP.replace("https://pages.kilousercontent.com", "https://widgets.example"),
  );
});

test("configured URL dollar sequences remain literal in the meta attribute", async () => {
  const url = "https://widgets.example/$&/$'/$1/frame/v2/";
  const assets = outputFrameAssets({ fetch: async () => asset() }, url, origin);
  const body = await (await assets.fetch(new Request(origin))).text();
  assert.ok(body.includes('content="https://widgets.example/$&amp;/$\'/$1/frame/v2/"'));
  assert.equal(body.match(/<body>/g).length, 1);
});

// The frame URL is the one host setting the shell carries. The viewer bundle
// carries its own library catalog revision (shared/library-catalog.ts).
test("a configured shell is the build's HTML with one meta, the frame URL", async () => {
  const assets = outputFrameAssets({ fetch: async () => asset() }, frame, origin);
  const body = await (await assets.fetch(new Request(origin))).text();
  const meta = `<meta name="pages-output-frame-url" content="${frame}" />`;
  assert.equal(body, html.replace("</head>", `${meta}</head>`));
});

const pagePath = "/p/1a160b47-6df1-4983-81eb-489ca5a26812";
const parent = "https://workspace.example:8443";
async function policy(path, allowed, method = "GET") {
  const response = await worker.fetch(new Request(origin + path, { method }), {
    NOTEBOOK_CLOUD_PUBLIC_ORIGIN: origin,
    PAGES_EMBED_ORIGIN: allowed,
    ASSETS: { fetch: async () => asset() },
  });
  return response.headers.get("content-security-policy");
}

test("only an explicit Page embed admits the deployment’s configured parent", async () => {
  for (const method of ["GET", "HEAD"]) {
    assert.equal(
      await policy(pagePath + "/sample?embed=1", parent, method),
      VIEWER_CSP.replace("frame-ancestors 'none'", "frame-ancestors " + parent),
    );
  }
  for (const path of [
    pagePath,
    pagePath + "?embed=0",
    pagePath + "?embed=1&embed=1",
    "/?embed=1",
    "/p/bad?embed=1",
    "/inbox?embed=1",
    "/pages?embed=1",
  ])
    assert.equal(await policy(path, parent), VIEWER_CSP);
  assert.equal(await policy(pagePath + "?embed=1"), VIEWER_CSP);
});

test("untrusted or malformed embed origin configuration fails closed", async () => {
  for (const value of [
    "*",
    "https://*.example",
    "https://workspace.example/path",
    "https://a@workspace.example",
    "https://workspace.example?x",
    "https://workspace.example;",
    "https://workspace.example https://other.example",
    "http://workspace.example",
    "https://localhost:9917",
    "https://local.localhost:9917",
    "https://127.0.0.1:9917",
    "https://127.0.0.2:9917",
    "https://[::1]:9917",
    "https://workspace.example/",
    "null",
    "https://pages.kilousercontent.com",
  ]) {
    assert.equal(await policy(pagePath + "?embed=1", value), VIEWER_CSP, value);
    const assets = { fetch: async () => asset() };
    assert.equal(
      outputFrameAssets(assets, undefined, origin, undefined, undefined, false, value),
      assets,
      value,
    );
  }
});

test("gateway applies embed policy to Page HTML only, without caching", async () => {
  const env = {
    NOTEBOOK_CLOUD_PUBLIC_ORIGIN: origin,
    PAGES_EMBED_ORIGIN: parent,
    ASSETS: { fetch: async () => asset() },
  };
  for (const path of [pagePath, pagePath + "/sample", "/pages", "/"]) {
    const response = await worker.fetch(new Request(origin + path + "?embed=1"), env);
    assert.equal(response.status, 200, path);
    assert.equal(
      response.headers.get("content-security-policy"),
      path.startsWith("/p/")
        ? VIEWER_CSP.replace("frame-ancestors 'none'", "frame-ancestors " + parent)
        : VIEWER_CSP,
      path,
    );
    if (path.startsWith("/p/")) assert.equal(response.headers.get("cache-control"), "no-store");
  }
});

test("HTTP frame parents require an explicit port and a loopback Pages deployment", async () => {
  const local = "http://localhost:9916";
  const allowed = "http://127.0.0.1:9917";
  for (const [site, embed, expected] of [
    [local, allowed, allowed],
    [origin, allowed, "'none'"],
    [local, "http://localhost", "'none'"],
    [local, "http://other.example:9917", "'none'"],
    [local, "http://localhost:9917/path", "'none'"],
  ]) {
    const res = await worker.fetch(new Request(site + pagePath + "?embed=1"), {
      NOTEBOOK_CLOUD_PUBLIC_ORIGIN: site,
      PAGES_EMBED_ORIGIN: embed,
      ASSETS: { fetch: async () => asset() },
    });
    assert.equal(
      res.headers.get("content-security-policy").split("frame-ancestors ")[1].split(";")[0],
      expected,
    );
  }
});
