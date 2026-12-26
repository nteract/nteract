import assert from "node:assert/strict";
import { after, test } from "node:test";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import { JSDOM } from "jsdom";

const dom = new JSDOM("<!doctype html><body></body>", {
  url: "http://localhost/p/page-a",
  pretendToBeVisual: true,
});
const saved = new Map();
for (const [key, value] of Object.entries({
  window: dom.window,
  document: dom.window.document,
  navigator: dom.window.navigator,
  HTMLElement: dom.window.HTMLElement,
  location: dom.window.location,
  IS_REACT_ACT_ENVIRONMENT: true,
})) {
  saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
  Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
}
const originalFetch = globalThis.fetch;
after(() => {
  globalThis.fetch = originalFetch;
  dom.window.close();
  for (const [key, descriptor] of saved)
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else delete globalThis[key];
});
const require = createRequire(import.meta.url);
const bundle = await build({
  entryPoints: [fileURLToPath(new URL("./SharingControls.tsx", import.meta.url))],
  bundle: true,
  write: false,
  platform: "node",
  format: "esm",
  jsx: "automatic",
  plugins: [
    {
      name: "test-component",
      setup(build) {
        build.onResolve({ filter: /^[^./]/ }, ({ path }) => {
          if (path === "@nteract/sharing-panel") return;
          return { path: pathToFileURL(require.resolve(path)).href, external: true };
        });
        build.onLoad({ filter: /\.css$/ }, () => ({ contents: "", loader: "empty" }));
      },
    },
  ],
});
const { SharingControls } = await import(
  `data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].contents).toString("base64")}`
);
const { createElement, act, StrictMode } = await import("react");
const { createRoot } = await import("react-dom/client");
const session = (pageId = "page-a", principal = "account-a") => ({
  pageId,
  identity: { principal },
  canManageAccess: true,
  access: { canRead: true, role: "owner", revision: 1 },
});
const ledger = (revision = 1, principal = "account-a") => ({
  owner: { principal, displayName: `${principal} owner` },
  access: { canManageAccess: true, revision },
  members: [],
  invites: [],
});
const json = (body, status = 200) => Response.json(body, { status });
function deferred() {
  let resolve;
  const promise = new Promise((yes) => {
    resolve = yes;
  });
  return { promise, resolve };
}
async function fixture(
  t,
  fetch,
  {
    current = session(),
    inheritedProject,
    strict = false,
    grants = () => json({ agents: [] }),
  } = {},
) {
  globalThis.fetch = (url, options) =>
    url === "/api/auth/grants"
      ? grants(options)
      : url.startsWith("/api/link-preview?")
        ? json({ snapshot: null, revision: 0 })
        : fetch(url, options);
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  let props = { session: current, inheritedProject };
  const render = () =>
    root.render(
      strict
        ? createElement(StrictMode, null, createElement(SharingControls, props))
        : createElement(SharingControls, props),
    );
  await act(render);
  t.after(async () => {
    await act(() => root.unmount());
    container.remove();
  });
  return {
    container,
    current,
    async render(next = current) {
      props = { session: next, inheritedProject };
      await act(render);
    },
    async toggle() {
      await act(() => container.querySelector('button[aria-haspopup="dialog"]').click());
    },
    async manage() {
      await act(() => container.querySelector(".share-access-entry").click());
    },
    async submit() {
      await act(() =>
        container
          .querySelector("form")
          .dispatchEvent(new dom.window.Event("submit", { bubbles: true, cancelable: true })),
      );
    },
    async typeEmail(value) {
      await act(() => {
        const input = container.querySelector('input[type="email"]');
        Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, "value").set.call(
          input,
          value,
        );
        input.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
      });
    },
    async settle(response, value) {
      await act(async () => {
        response.resolve(value);
        await response.promise;
      });
    },
  };
}

test("preloads on mount and opens repeatedly without blanking or fetching again", async (t) => {
  let calls = 0;
  const f = await fixture(t, async () => {
    calls++;
    return json(ledger());
  });
  assert.equal(calls, 1);
  assert.equal(f.container.querySelector('[role="dialog"]'), null);
  for (let i = 0; i < 3; i++) {
    await f.toggle();
    await f.manage();
    assert.match(f.container.textContent, /account-a owner/);
    assert.doesNotMatch(f.container.textContent, /Loading/);
    await f.toggle();
  }
  assert.equal(calls, 1);
});

test("known owner can compose while preloading, but cannot submit without the server revision", async (t) => {
  const response = deferred();
  let calls = 0;
  const f = await fixture(t, () => {
    calls++;
    return response.promise;
  });
  await f.toggle();
  assert.ok(f.container.querySelector('input[type="email"]'));
  assert.equal(f.container.querySelector('button[type="submit"]'), null);
  await typeName(f.container, "River");
  assert.match(f.container.textContent, /Loading sharing settings/);
  assert.doesNotMatch(f.container.textContent, /complete email/);
  await f.typeEmail("pat@example.org");
  assert.equal(f.container.querySelector('button[type="submit"]').disabled, true);
  assert.doesNotMatch(f.container.textContent, /Only the owner/);
  await f.submit();
  assert.equal(calls, 1);
  await f.settle(response, json(ledger()));
  await f.manage();
  assert.match(f.container.textContent, /account-a owner/);
});

test("temporary preload failure preserves the owner's visible invite draft through retry", async (t) => {
  const preload = deferred(),
    retry = deferred();
  let calls = 0;
  const f = await fixture(t, () => (++calls === 1 ? preload.promise : retry.promise));
  await f.toggle();
  await f.typeEmail("colleague@example.com");
  await f.settle(preload, json({ error: "Sharing is temporarily unavailable" }, 503));
  assert.equal(f.container.querySelector('input[type="email"]').value, "colleague@example.com");
  assert.match(f.container.textContent, /Add a person/);
  assert.doesNotMatch(f.container.textContent, /Only the owner/);
  assert.match(f.container.querySelector('[role="alert"]').textContent, /temporarily unavailable/);
  assert.equal(f.container.querySelector('button[type="submit"]').disabled, true);
  await f.submit();
  assert.equal(calls, 1);
  const button = [...f.container.querySelectorAll("button")].find(
    (button) => button.textContent === "Retry sharing settings",
  );
  await act(() => button.click());
  assert.equal(f.container.querySelector('input[type="email"]').value, "colleague@example.com");
  assert.equal(f.container.querySelector('button[type="submit"]').disabled, true);
  await f.settle(retry, json(ledger()));
  assert.equal(f.container.querySelector('input[type="email"]').value, "colleague@example.com");
  assert.equal(f.container.querySelector('button[type="submit"]').disabled, false);
  assert.equal(f.container.querySelector('[role="alert"]'), null);
  assert.equal(calls, 2);
});

test("a write completing while closed updates the cache and keeps busy on reopen", async (t) => {
  const response = deferred();
  let gets = 0,
    posts = 0;
  const f = await fixture(t, (_url, options) => {
    if (options.method === "POST") {
      posts++;
      return response.promise;
    }
    gets++;
    return Promise.resolve(json(ledger()));
  });
  await f.toggle();
  await f.typeEmail("colleague@example.com");
  await f.submit();
  await f.toggle();
  await f.toggle();
  assert.equal(f.container.querySelector('button[type="submit"]').disabled, true);
  await f.submit();
  assert.equal(posts, 1);
  const updated = ledger(2);
  updated.invites = [{ id: "invite", email: "colleague@example.com", role: "viewer" }];
  await f.toggle();
  await f.settle(response, json(updated));
  await f.toggle();
  await f.manage();
  // Emails stay masked until the row is hovered or focused.
  assert.match(f.container.textContent, /c•••@example\.com/);
  assert.doesNotMatch(f.container.textContent, /colleague@example\.com/);
  assert.equal(gets, 1);
});

test("account/Page switch never renders the previous private ledger or its delayed response", async (t) => {
  const delayed = deferred();
  const f = await fixture(t, (url) =>
    url.endsWith("page-a") ? delayed.promise : Promise.resolve(json(ledger(2, "account-b"))),
  );
  await f.toggle();
  await f.render(session("page-b", "account-b"));
  assert.equal(f.container.querySelector('[role="dialog"]'), null);
  await f.toggle();
  await f.settle(delayed, json(ledger()));
  await f.manage();
  assert.match(f.container.textContent, /account-b owner/);
  assert.doesNotMatch(f.container.textContent, /account-a owner/);
});

test("session access loss clears cached rows and restoration preloads again", async (t) => {
  let calls = 0;
  const f = await fixture(t, async () => {
    calls++;
    return json(ledger());
  });
  await f.toggle();
  f.current.authRequired = true;
  await f.render();
  assert.doesNotMatch(f.container.textContent, /account-a owner/);
  assert.equal(f.container.querySelector("form"), null);
  f.current.authRequired = false;
  await f.render();
  await f.manage();
  assert.match(f.container.textContent, /account-a owner/);
  assert.equal(calls, 2);
});

test("an access error exposes retry without cached owner controls", async (t) => {
  let failure = true;
  const f = await fixture(t, async () =>
    failure ? json({ error: "Sharing access was removed" }, 403) : json(ledger()),
  );
  await f.toggle();
  assert.match(f.container.textContent, /Sharing access was removed/);
  assert.equal(f.container.querySelector("form"), null);
  failure = false;
  const retry = [...f.container.querySelectorAll("button")].find(
    (button) => button.textContent === "Retry sharing settings",
  );
  await act(() => retry.click());
  await f.manage();
  assert.match(f.container.textContent, /account-a owner/);
});

test("StrictMode effect restart can still preload sharing", async (t) => {
  const f = await fixture(t, async () => json(ledger()), { strict: true });
  await f.toggle();
  await f.manage();
  assert.match(f.container.textContent, /account-a owner/);
  assert.doesNotMatch(f.container.textContent, /Loading/);
});

test("an owner without company email proof sees no company link option", async (t) => {
  const f = await fixture(t, async () =>
    json({ ...ledger(), domainOptions: [], domainView: null }),
  );
  await f.toggle();
  await f.manage();
  assert.match(f.container.textContent, /account-a owner/);
  assert.equal(f.container.querySelector(".page-domain-sharing"), null);
  assert.doesNotMatch(f.container.textContent, /Anyone at/);
});

test("an unproven stored company audience shows a note and can be switched to Restricted", async (t) => {
  const posts = [];
  const f = await fixture(t, async (_url, options) => {
    if (options.method === "POST") {
      posts.push(JSON.parse(options.body));
      return json({ ...ledger(2), domainOptions: [], domainView: null, receipt: { revision: 2 } });
    }
    return json({
      ...ledger(),
      domainOptions: [],
      domainView: { domain: "anaconda.com", namespace: "fixture" },
      domainViewOwnerVerified: false,
    });
  });
  await f.toggle();
  await f.manage();
  const select = f.container.querySelector(".page-domain-sharing select");
  assert.equal(select.value, "anaconda.com");
  assert.deepEqual(
    [...select.options].map((option) => option.textContent),
    ["Restricted", "Anyone at anaconda.com with the link"],
  );
  const note = f.container.querySelector(".page-domain-sharing-note");
  assert.match(note.textContent, /not signed in with a verified anaconda\.com email/);
  assert.match(note.textContent, /can still open/);
  await act(() => {
    select.value = "";
    select.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
  });
  assert.equal(posts.length, 1);
  assert.equal(posts[0].action, "set_domain_view");
  assert.equal(posts[0].domain, null);
  assert.equal(f.container.querySelector(".page-domain-sharing"), null);
});

const companyLedger = (proof, revision = 1) => ({
  ...ledger(revision),
  domainOptions: proof === "verified" ? ["anaconda.com"] : [],
  domainProof: { "anaconda.com": proof },
  domainView: null,
});
const flush = () => act(() => new Promise((resolve) => setTimeout(resolve, 0)));
const expiredCopy =
  /Your company email verification expired\. Sign in again with the same account to enable company sharing\./;
function companyOption(container) {
  return [...container.querySelectorAll(".page-domain-sharing option")].find(
    (option) => option.value === "anaconda.com",
  );
}

test("company proof that expires while the panel is open disables the option and offers sign-in, then recovers", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "Date"], now: 1_800_000_000_000 });
  // The freshness window runs on performance.now(); follow the mocked timers.
  t.mock.method(globalThis.performance, "now", () => Date.now());
  let proof = "verified",
    gets = 0;
  const f = await fixture(t, async () => {
    gets++;
    return json(companyLedger(proof));
  });
  await f.toggle();
  await f.manage();
  assert.equal(companyOption(f.container).disabled, false);
  assert.equal(f.container.querySelector(".page-domain-sharing-note"), null);
  proof = "expired";
  await act(() => t.mock.timers.tick(30_001));
  await flush();
  assert.equal(companyOption(f.container).disabled, true);
  assert.equal(f.container.querySelector(".page-domain-sharing select").value, "");
  const note = f.container.querySelector(".page-domain-sharing-note");
  assert.match(note.textContent, expiredCopy);
  const signIn = [...note.querySelectorAll("a")].find((a) => a.textContent === "Sign in again");
  assert.equal(signIn.getAttribute("href"), "/api/auth/login");
  assert.equal(signIn.getAttribute("target"), "_blank");
  // Returning from the sign-in tab bypasses the freshness window.
  proof = "verified";
  const before = gets;
  await act(() => dom.window.dispatchEvent(new dom.window.Event("focus")));
  await flush();
  assert.equal(gets, before + 1);
  assert.equal(companyOption(f.container).disabled, false);
  assert.equal(f.container.querySelector(".page-domain-sharing-note"), null);
});

test("company proof that expires before the owner's choice lands shows sign-in instead of a dead-end retry", async (t) => {
  let proof = "verified";
  const posts = [];
  const f = await fixture(t, async (_url, options) => {
    if (options.method === "POST") {
      posts.push(JSON.parse(options.body));
      if (proof !== "verified")
        return json(
          {
            error:
              "Your anaconda.com email verification expired. Sign in again with the same account to share with anaconda.com",
            code: "company_email_proof_required",
          },
          403,
        );
      return json({
        ...companyLedger("verified", 2),
        domainView: { domain: "anaconda.com", namespace: "fixture" },
        domainViewOwnerVerified: true,
        receipt: { revision: 2 },
      });
    }
    return json(companyLedger(proof));
  });
  await f.toggle();
  await f.manage();
  proof = "expired";
  const select = () => f.container.querySelector(".page-domain-sharing select");
  await act(() => {
    select().value = "anaconda.com";
    select().dispatchEvent(new dom.window.Event("change", { bubbles: true }));
  });
  await flush();
  assert.equal(posts.length, 1);
  assert.equal(select().value, "");
  assert.equal(companyOption(f.container).disabled, true);
  assert.match(f.container.querySelector(".page-domain-sharing-note").textContent, expiredCopy);
  assert.match(f.container.textContent, /account-a owner/);
  assert.equal(
    [...f.container.querySelectorAll("button")].some(
      (button) => button.textContent === "Retry sharing settings",
    ),
    false,
  );
  // After signing in again elsewhere, an explicit refresh restores the choice.
  proof = "verified";
  const refresh = [...f.container.querySelectorAll("button")].find(
    (button) => button.textContent === "Refresh sharing settings",
  );
  await act(() => refresh.click());
  await flush();
  assert.equal(companyOption(f.container).disabled, false);
  await act(() => {
    select().value = "anaconda.com";
    select().dispatchEvent(new dom.window.Event("change", { bubbles: true }));
  });
  await flush();
  assert.equal(posts.length, 2);
  assert.equal(select().value, "anaconda.com");
  assert.equal(f.container.querySelector(".page-domain-sharing-note"), null);
});

test("a personal-account owner with a missing company proof still sees no company row", async (t) => {
  const f = await fixture(t, async () => json(companyLedger("missing")));
  await f.toggle();
  await f.manage();
  assert.match(f.container.textContent, /account-a owner/);
  assert.equal(f.container.querySelector(".page-domain-sharing"), null);
});

const acme = { id: "org-acme", name: "Acme Research" };
const organizationLedger = (stored, { revision = 1, proof = "verified" } = {}) => ({
  ...ledger(revision),
  domainOptions: [],
  domainView: null,
  organizationOptions: proof === "verified" ? [acme] : [],
  organizationProof: { [acme.id]: proof },
  organizationAccess: stored ? { ...acme, ...stored } : null,
  ...(stored && { organizationAccessOwnerVerified: proof === "verified" }),
});
const linkSelect = (container) => container.querySelector(".page-domain-sharing select");
const roleSelect = (container) => container.querySelector(".page-organization-role");
async function choose(select, value) {
  await act(() => {
    select.value = value;
    select.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
  });
}

test("an owner shares with an organization, sets its role, and Restricted withdraws it", async (t) => {
  const posts = [];
  let current = organizationLedger(null);
  const f = await fixture(t, async (_url, options) => {
    if (options.method === "POST") {
      const body = JSON.parse(options.body);
      posts.push(body);
      current = organizationLedger(body.organization_id ? { role: body.role } : null, {
        revision: current.access.revision + 1,
      });
      return json({ ...current, receipt: { revision: current.access.revision } });
    }
    return json(current);
  });
  await f.toggle();
  await f.manage();
  assert.deepEqual(
    [...linkSelect(f.container).options].map((option) => option.textContent),
    ["Restricted", "Anyone in Acme Research with the link"],
  );
  assert.equal(roleSelect(f.container), null);
  await choose(linkSelect(f.container), "org:org-acme");
  await flush();
  const { action, organization_id, role } = posts[0];
  assert.deepEqual(
    { action, organization_id, role },
    { action: "set_organization_access", organization_id: acme.id, role: "viewer" },
  );
  assert.equal(linkSelect(f.container).value, "org:org-acme");
  assert.match(f.container.textContent, /Can view\. Members of Acme Research who sign in/);
  await choose(roleSelect(f.container), "editor");
  await flush();
  assert.equal(posts[1].action, "set_organization_access");
  assert.equal(posts[1].organization_id, acme.id);
  assert.equal(posts[1].role, "editor");
  assert.match(f.container.textContent, /Can edit\. Members of Acme Research/);
  await choose(linkSelect(f.container), "");
  await flush();
  assert.deepEqual(
    { action: posts[2].action, organization_id: posts[2].organization_id },
    { action: "set_organization_access", organization_id: null },
  );
  assert.equal(linkSelect(f.container).value, "");
  assert.equal(roleSelect(f.container), null);
});

test("an owner who can't prove a stored company domain may only lower its role or withdraw it", async (t) => {
  const posts = [];
  let current = {
    ...companyLedger("expired"),
    domainView: { domain: "anaconda.com", namespace: "fixture", role: "commenter" },
    domainViewOwnerVerified: false,
  };
  const f = await fixture(t, async (_url, options) => {
    if (options.method === "POST") {
      const body = JSON.parse(options.body);
      posts.push(body);
      current = {
        ...current,
        ...ledger(current.access.revision + 1),
        domainView: body.domain ? { ...current.domainView, role: body.role } : null,
        ...(!body.domain && { domainViewOwnerVerified: undefined }),
      };
      return json({ ...current, receipt: { revision: current.access.revision } });
    }
    return json(current);
  });
  await f.toggle();
  await f.manage();
  const select = roleSelect(f.container);
  assert.equal(select.disabled, false);
  assert.deepEqual(
    [...select.options].map((option) => [option.value, option.disabled]),
    [
      ["viewer", false],
      ["commenter", false],
      ["editor", true],
    ],
  );
  assert.match(
    f.container.querySelector(".page-domain-sharing-note").textContent,
    /You can lower their role, or choose Restricted/,
  );
  await choose(select, "viewer");
  await flush();
  assert.deepEqual(
    { action: posts[0].action, domain: posts[0].domain, role: posts[0].role },
    { action: "set_domain_view", domain: "anaconda.com", role: "viewer" },
  );
  assert.deepEqual(
    [...roleSelect(f.container).options].map((option) => option.disabled),
    [false, true, true],
  );
  // Restricted withdraws it, with no proof either.
  await choose(linkSelect(f.container), "");
  await flush();
  assert.deepEqual(
    { action: posts[1].action, domain: posts[1].domain },
    { action: "set_domain_view", domain: null },
  );
  assert.equal(roleSelect(f.container), null);
});

test("an owner shares with a company domain, sets its role, and Restricted withdraws it", async (t) => {
  const posts = [];
  let current = companyLedger("verified");
  const f = await fixture(t, async (_url, options) => {
    if (options.method === "POST") {
      const body = JSON.parse(options.body);
      posts.push(body);
      current = {
        ...companyLedger("verified", current.access.revision + 1),
        domainView: body.domain
          ? { domain: body.domain, namespace: "fixture", role: body.role }
          : null,
        ...(body.domain && { domainViewOwnerVerified: true }),
      };
      return json({ ...current, receipt: { revision: current.access.revision } });
    }
    return json(current);
  });
  await f.toggle();
  await f.manage();
  assert.equal(roleSelect(f.container), null);
  await choose(linkSelect(f.container), "anaconda.com");
  await flush();
  const { action, domain, role } = posts[0];
  assert.deepEqual(
    { action, domain, role },
    { action: "set_domain_view", domain: "anaconda.com", role: "viewer" },
  );
  assert.match(f.container.textContent, /People can/);
  assert.match(
    f.container.textContent,
    /Can view\. People who sign in with a verified anaconda\.com email can open the link/,
  );
  await choose(roleSelect(f.container), "editor");
  await flush();
  assert.deepEqual(
    { action: posts[1].action, domain: posts[1].domain, role: posts[1].role },
    { action: "set_domain_view", domain: "anaconda.com", role: "editor" },
  );
  assert.equal(roleSelect(f.container).value, "editor");
  assert.match(
    f.container.textContent,
    /Can edit\. People who sign in with a verified anaconda\.com/,
  );
  await choose(linkSelect(f.container), "");
  await flush();
  assert.deepEqual(
    { action: posts[2].action, domain: posts[2].domain },
    { action: "set_domain_view", domain: null },
  );
  assert.equal(roleSelect(f.container), null);
});

test("an organization the owner can no longer prove stays shared, with sign-in and Restricted", async (t) => {
  const f = await fixture(t, async () =>
    json(organizationLedger({ role: "commenter" }, { proof: "expired" })),
  );
  await f.toggle();
  await f.manage();
  assert.equal(linkSelect(f.container).value, "org:org-acme");
  assert.equal(linkSelect(f.container).options[1].disabled, true);
  assert.equal(roleSelect(f.container).disabled, true);
  const note = f.container.querySelector(".page-domain-sharing-note");
  assert.match(note.textContent, /membership in Acme Research needs confirming/);
  assert.match(note.textContent, /Members of Acme Research can still open this Page/);
  assert.ok([...note.querySelectorAll("a")].some((a) => a.textContent === "Sign in again"));
});

test("an owner who belongs to no organization and has no grant sees no link access row", async (t) => {
  const f = await fixture(t, async () => json(organizationLedger(null, { proof: "missing" })));
  await f.toggle();
  await f.manage();
  assert.match(f.container.textContent, /account-a owner/);
  assert.equal(f.container.querySelector(".page-domain-sharing"), null);
});

test("a personal-account owner shares with anyone signed in, as Can view or Can comment only, and Restricted withdraws it", async (t) => {
  const posts = [];
  let current = { ...organizationLedger(null, { proof: "missing" }), signedInLink: null };
  const f = await fixture(t, async (_url, options) => {
    if (options.method === "POST") {
      const body = JSON.parse(options.body);
      posts.push({ action: body.action, role: body.role });
      const revision = current.access.revision + 1;
      current = {
        ...current,
        access: { ...current.access, revision },
        signedInLink: body.role ? { role: body.role } : null,
      };
      return json({ ...current, receipt: { revision } });
    }
    return json(current);
  });
  await f.toggle();
  assert.match(f.container.textContent, /Only you/);
  await f.manage();
  assert.equal(linkSelect(f.container).value, "", "a Page starts Restricted");
  assert.deepEqual(
    [...linkSelect(f.container).options].map((option) => option.textContent),
    ["Restricted", "Anyone signed in with the link"],
  );
  await choose(linkSelect(f.container), "link:signed-in");
  await flush();
  assert.match(f.container.textContent, /Can view\. Anyone who signs in can open the link/);
  assert.match(f.container.textContent, /read the comments/);
  assert.match(f.container.textContent, /also applies to sub-pages/);
  assert.match(f.container.textContent, /Anyone signed in · Can view/);
  assert.deepEqual(
    [...roleSelect(f.container).options].map((option) => option.value),
    ["viewer", "commenter"],
  );
  await choose(roleSelect(f.container), "commenter");
  await flush();
  await choose(linkSelect(f.container), "");
  await flush();
  assert.deepEqual(posts, [
    { action: "set_signed_in_link", role: "viewer" },
    { action: "set_signed_in_link", role: "commenter" },
    { action: "set_signed_in_link", role: null },
  ]);
  assert.equal(linkSelect(f.container).value, "");
  assert.equal(roleSelect(f.container), null);
});

test("Copy link keeps the slug the address shows for this Page, and adds none", async (t) => {
  const pageId = "1a160b47-6df1-4983-81eb-489ca5a26812";
  const other = "2b160b47-6df1-4983-81eb-489ca5a26812";
  const copied = [];
  const clipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText: async (value) => copied.push(value) },
  });
  t.after(() => {
    if (clipboard) Object.defineProperty(navigator, "clipboard", clipboard);
    else delete navigator.clipboard;
    dom.window.history.replaceState(null, "", "/p/page-a");
  });
  const f = await fixture(t, async () => json(ledger()), { current: session(pageId) });
  for (const [address, expected] of [
    [`/p/${pageId}`, `http://localhost/p/${pageId}`],
    [`/p/${pageId}/Some-Title`, `http://localhost/p/${pageId}/Some-Title`],
    [`/p/${pageId}/Some-Title#goals`, `http://localhost/p/${pageId}/Some-Title`],
    // An address naming another Page lends this one no slug.
    [`/p/${other}/Some-Title`, `http://localhost/p/${pageId}`],
  ]) {
    dom.window.history.replaceState(null, "", address);
    await f.toggle();
    const copy = f.container.querySelector('button[aria-label="Copy link"]');
    await act(async () => copy.click());
    assert.equal(copied.at(-1), expected, address);
    await f.toggle();
  }
});

const pickerInput = (container) => container.querySelector(".member-picker input");
async function typeName(container, value) {
  await act(() => {
    const input = pickerInput(container);
    Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, "value").set.call(
      input,
      value,
    );
    input.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
  });
}
/** Past the picker's pause before a search, and the answer after it. */
const afterPause = () => act(() => new Promise((resolve) => setTimeout(resolve, 320)));

test("without member search the same field takes email only", async (t) => {
  const f = await fixture(t, async () =>
    json({ ...organizationLedger(null), memberSearch: false }),
  );
  await f.toggle();
  await flush();
  assert.equal(pickerInput(f.container).placeholder, "Enter email address");
});

test("an owner finds a colleague by name and adds them; the grant names only the picked id", async (t) => {
  const searches = [];
  const posts = [];
  let current = { ...organizationLedger(null), memberSearch: true };
  const f = await fixture(t, async (url, options) => {
    if (String(url).startsWith("/api/organization-members")) {
      searches.push(JSON.parse(options.body));
      return json({
        members: [
          { id: "jesse-person", name: "Jesse Doe", image_url: "https://avatars.example/j.png" },
          { id: "jessica-person", name: "Jessica Roe", image_url: null },
        ],
      });
    }
    if (options.method === "POST") {
      const body = JSON.parse(options.body);
      posts.push(body);
      current = {
        ...current,
        access: { ...current.access, revision: current.access.revision + 1 },
        members: [
          { principal: "user:kilo:jesse-person", role: body.role, displayName: "Jesse Doe" },
        ],
      };
      return json({ ...current, receipt: { revision: current.access.revision } });
    }
    return json(current);
  });
  await f.toggle();
  await flush();
  assert.ok(pickerInput(f.container), "the picker shows");
  await typeName(f.container, "j");
  await afterPause();
  assert.equal(searches.length, 0, "one letter searches nothing");
  await typeName(f.container, "jes");
  await afterPause();
  assert.deepEqual(searches, [{ organization_id: acme.id, query: "jes" }]);
  const results = [...f.container.querySelectorAll(".member-picker-results button")];
  assert.deepEqual(
    results.map((button) => button.closest("li").querySelector(".member-picker-name").textContent),
    ["Jesse Doe", "Jessica Roe"],
  );
  const avatar = results[0].closest("li").querySelector("img");
  assert.equal(avatar.getAttribute("referrerpolicy"), "no-referrer");
  assert.equal(avatar.getAttribute("alt"), "");
  assert.equal(results[1].closest("li").querySelector("img"), null);
  assert.equal(results[1].closest("li").querySelector(".member-picker-initials").textContent, "JR");
  assert.equal(posts.length, 0);
  await act(() => results[0].click());
  assert.equal(posts.length, 0, "picking a result does not grant access");
  await choose(f.container.querySelector(".member-picker-actions select"), "editor");
  await f.submit();
  await flush();
  assert.equal(posts.length, 1);
  const { nonce, ...grant } = posts[0];
  assert.ok(nonce);
  assert.deepEqual(grant, {
    action: "grant_organization_member",
    organization_id: acme.id,
    member_id: "jesse-person",
    role: "editor",
    expected_revision: 1,
  });
  assert.match(f.container.textContent, /Access updated/);
  assert.equal(pickerInput(f.container).value, "", "a grant clears the search");
  await f.manage();
  const access = f.container.querySelector('select[aria-label="Role for Jesse Doe"]');
  assert.equal(access.value, "editor");
  await choose(access, "commenter");
  await flush();
  assert.equal(posts[1].action, "set_role");
  assert.equal(posts[1].principal, "user:kilo:jesse-person");
  assert.equal(posts[1].role, "commenter");
  assert.equal(posts[1].expected_revision, 2);
  assert.equal(
    f.container.querySelector('select[aria-label="Role for Jesse Doe"]').value,
    "commenter",
  );
  assert.equal(searches.length, 1, "changing current access needs no second search");
  assert.ok(
    [...f.container.querySelectorAll('[role="status"]')].some(
      (node) => node.textContent === "Access updated.",
    ),
  );
});

test("an outage fails one search and keeps the picker; no organization search hides it", async (t) => {
  let answer = 503;
  const f = await fixture(t, async (url) => {
    if (String(url).startsWith("/api/organization-members"))
      return answer === 503
        ? json(
            {
              error: "Searching your organization isn't available right now",
              code: "member_search_unavailable",
              retryable: true,
            },
            503,
          )
        : answer === 200
          ? json({ members: [{ id: "jesse-person", name: "Jesse Doe", image_url: null }] })
          : json(
              { error: "Organization search isn't used here", code: "member_search_unavailable" },
              404,
            );
    return json({ ...organizationLedger(null), memberSearch: true });
  });
  await f.toggle();
  await flush();
  await typeName(f.container, "jes");
  await afterPause();
  assert.ok(f.container.querySelector(".member-picker"), "an outage keeps the picker");
  assert.match(f.container.textContent, /isn't available right now\. Keep typing to try again/);
  answer = 200;
  await typeName(f.container, "jess");
  await afterPause();
  assert.equal(f.container.querySelectorAll(".member-picker-results button").length, 1);
  answer = 404;
  await typeName(f.container, "jesse");
  await afterPause();
  assert.equal(pickerInput(f.container).placeholder, "Enter email address");
});

test("a pick Kilo no longer confirms shows its refusal and keeps the Page's sharing", async (t) => {
  const refusal = deferred();
  let current = { ...organizationLedger(null), memberSearch: true };
  const f = await fixture(t, async (url, options) => {
    if (String(url).startsWith("/api/organization-members"))
      return json({ members: [{ id: "gone-person", name: "Gone Person", image_url: null }] });
    if (options.method === "POST") return refusal.promise;
    return json(current);
  });
  await f.toggle();
  await flush();
  await typeName(f.container, "gone");
  await afterPause();
  await act(() => f.container.querySelector(".member-picker-results button").click());
  const role = f.container.querySelector(".member-picker-actions select");
  await choose(role, "editor");
  await f.submit();
  assert.equal(role.disabled, true);
  assert.equal(f.container.querySelector(".member-picker-actions button").disabled, true);
  assert.match(f.container.textContent, /Adding…/);
  await act(() =>
    refusal.resolve(
      json(
        { error: "That person isn't a member of this organization now", code: "member_not_found" },
        404,
      ),
    ),
  );
  await flush();
  assert.equal(role.disabled, false);
  assert.equal(role.value, "editor");
  assert.match(f.container.textContent, /isn't a member of this organization now/);
  assert.ok(f.container.querySelector(".member-picker"), "the owner's sharing stays loaded");
  assert.match(f.container.querySelector(".add-person-field").textContent, /Gone Person/);
});

test("with several organizations the picker starts at the one the Page is shared with", async (t) => {
  const guild = { id: "org-guild", name: "Guild" };
  const searches = [];
  const f = await fixture(t, async (url, options) => {
    if (String(url).startsWith("/api/organization-members")) {
      searches.push(JSON.parse(options.body));
      return json({ members: [] });
    }
    return json({
      ...organizationLedger({ role: "viewer" }),
      organizationOptions: [acme, guild],
      organizationProof: { [acme.id]: "verified", [guild.id]: "verified" },
      organizationAccess: { ...guild, role: "viewer" },
      organizationAccessOwnerVerified: true,
      memberSearch: true,
    });
  });
  await f.toggle();
  await flush();
  const organizations = f.container.querySelector(
    '.member-picker select[aria-label^="Organization"]',
  );
  assert.equal(organizations.value, guild.id);
  await typeName(f.container, "jes");
  await afterPause();
  assert.deepEqual(searches, [{ organization_id: guild.id, query: "jes" }]);
  await choose(organizations, acme.id);
  await afterPause();
  assert.deepEqual(searches.at(-1), { organization_id: acme.id, query: "jes" });
});

test("a site without search or claimable email omits the form", async (t) => {
  const f = await fixture(t, async () =>
    json({ ...organizationLedger(null), emailInvitationsClaimable: false }),
  );
  await f.toggle();
  await flush();
  assert.equal(f.container.querySelector("form"), null);
  await f.manage();
  assert.ok(linkSelect(f.container));
});

test("the picker distinguishes equal names and adds the selected account as viewer", async (t) => {
  const ids = ["0190a0b0-0000-7000-8000-00000000a001", "0190a0b0-0000-7000-8000-00000000a002"];
  const posts = [];
  const ledger = { ...organizationLedger(null), memberSearch: true };
  const f = await fixture(t, async (url, options) => {
    if (String(url).startsWith("/api/organization-members"))
      return json({
        members:
          JSON.parse(options.body).query === "River"
            ? ids.map((id) => ({ id, name: "River Park", account_id: id }))
            : [],
      });
    if (options.method === "POST") posts.push(JSON.parse(options.body));
    return json(ledger);
  });
  await f.toggle();
  await flush();
  await typeName(f.container, "Unknown");
  await afterPause();
  assert.match(
    f.container.querySelector(".member-picker-status").textContent,
    /joined this organization/,
  );
  await typeName(f.container, "River");
  await afterPause();
  const buttons = [...f.container.querySelectorAll(".member-picker-results button")];
  assert.deepEqual(
    buttons.map((b) => b.closest("li").querySelector("small").textContent),
    ids.map((id) => `Account ${id}`),
  );
  assert.deepEqual(
    buttons.map((b) => b.querySelector(".member-picker-name").textContent),
    ids.map((id) => `River ParkAccount ${id}`),
  );
  await act(() => buttons[1].click());
  await f.submit();
  assert.equal(posts.length, 1);
  assert.equal(posts[0].member_id, ids[1]);
  assert.equal(posts[0].role, "viewer");
});

test("the owner can distinguish bare account grants and people who share a name", async (t) => {
  const ids = ["0a500000-0000-4000-8000-000000000001", "0a500000-0000-4000-8000-000000000002"];
  const members = ids.map((id) => ({ principal: `user:authsu:${id}`, role: "viewer" }));
  const f = await fixture(t, () => json({ ...ledger(), members }));
  await f.toggle();
  await f.manage();
  const names = () =>
    [...f.container.querySelectorAll("[data-sharing-person] strong")].map((e) => e.textContent);
  assert.deepEqual(
    names().slice(1),
    ids.map((id) => `Account ${id}`),
  );
  for (const member of members) member.displayName = "Alex";
  const named = await fixture(t, () => json({ ...ledger(), members }));
  await named.toggle();
  await named.manage();
  const rows = [...named.container.querySelectorAll("[data-sharing-person]")].slice(1);
  assert.deepEqual(
    rows.map((e) => e.querySelector("strong").textContent),
    ["Alex", "Alex"],
  );
  assert.deepEqual(
    rows.map((e) => e.querySelector("span").textContent),
    ids.map((id) => `Account ${id}`),
  );
  assert.deepEqual(
    [...named.container.querySelectorAll('button[aria-label^="Remove Alex"]')].map((button) =>
      button.getAttribute("aria-label"),
    ),
    ids.map((id) => `Remove Alex, Account ${id}`),
  );
});

test("unique named collaborators omit account IDs from text, tooltips, and aria-labels", async (t) => {
  const members = [
    {
      principal: "user:authsu:06006509-12e6-4071-8387-e5721df0beaa",
      role: "editor",
      displayName: "Jean Du Plessis",
    },
    {
      principal: "user:authsu:4dfe774d-a9a5-4bb0-a280-f2a64964f6c5",
      role: "viewer",
      displayName: "Igor Šćekić",
    },
  ];
  const f = await fixture(t, () => json({ ...ledger(), members }));
  await f.toggle();
  await f.manage();
  const rows = [...f.container.querySelectorAll("[data-sharing-row]")].slice(1);
  assert.deepEqual(
    rows.map((row) => row.querySelector("[data-sharing-person] strong").textContent),
    ["Jean Du Plessis", "Igor Šćekić"],
  );
  assert.deepEqual(
    rows.map((row) => row.querySelector("[data-sharing-person] span").textContent),
    ["", ""],
  );
  // Reveal row titles via hover and verify no Account UUID appears anywhere.
  const rowProps = (node) => node[Object.keys(node).find((key) => key.startsWith("__reactProps"))];
  for (const row of rows) await act(() => rowProps(row).onPointerEnter());
  assert.deepEqual(
    rows.map((row) => row.getAttribute("title")),
    ["Jean Du Plessis", "Igor Šćekić"],
  );
  assert.deepEqual(
    rows.map((row) => row.querySelector("button").getAttribute("aria-label")),
    ["Remove Jean Du Plessis", "Remove Igor Šćekić"],
  );
  assert.deepEqual(
    rows.map((row) => row.querySelector("button").getAttribute("title")),
    ["Remove Jean Du Plessis", "Remove Igor Šćekić"],
  );
  assert.doesNotMatch(f.container.innerHTML, /Account /);
});

test("a collaborator sharing the owner's display name shows an account ID", async (t) => {
  const id = "06006509-12e6-4071-8387-e5721df0beaa";
  const base = ledger();
  const f = await fixture(t, () =>
    json({
      ...base,
      owner: { principal: "account-a", displayName: "Kyle Kelley" },
      members: [
        {
          principal: `user:authsu:${id}`,
          role: "viewer",
          displayName: "kyle kelley",
        },
      ],
    }),
  );
  await f.toggle();
  await f.manage();
  const person = f.container.querySelectorAll("[data-sharing-person]")[1];
  assert.equal(person.querySelector("strong").textContent, "kyle kelley");
  assert.equal(person.querySelector("span").textContent, `Account ${id}`);
  assert.ok(f.container.querySelector(`button[aria-label="Remove kyle kelley, Account ${id}"]`));
});

test("Page sharing rows render profile pictures and fall back to the person icon on error or when absent", async (t) => {
  const ownerUrl = "https://avatars.example/owner.png";
  const memberUrl = "https://avatars.example/jesse.png";
  const f = await fixture(t, () =>
    json({
      ...ledger(),
      owner: { principal: "account-a", displayName: "Owner", imageUrl: ownerUrl },
      members: [
        {
          principal: "user:kilo:jesse",
          role: "editor",
          displayName: "Jesse Doe",
          imageUrl: memberUrl,
        },
        { principal: "user:kilo:nophoto", role: "viewer", displayName: "No Photo" },
      ],
    }),
  );
  await f.toggle();
  await f.manage();
  const rows = [...f.container.querySelectorAll("[data-sharing-row]")];
  assert.equal(rows.length, 3, f.container.innerHTML);
  const ownerImg = rows[0].querySelector("img[data-sharing-avatar]");
  const memberImg = rows[1].querySelector("img[data-sharing-avatar]");
  assert.equal(ownerImg?.getAttribute("src"), ownerUrl);
  assert.equal(ownerImg?.getAttribute("referrerpolicy"), "no-referrer");
  assert.equal(memberImg?.getAttribute("src"), memberUrl);
  assert.equal(rows[2].querySelector("img[data-sharing-avatar]"), null);
  assert.ok(rows[2].querySelector("svg"), "absent imageUrl renders the fallback icon");

  // Trigger React's onError handler on the member avatar to verify fallback.
  const reactProps = Object.entries(memberImg).find(([key]) => key.startsWith("__reactProps$"))[1];
  await act(async () => reactProps.onError());
  assert.equal(rows[1].querySelector("img[data-sharing-avatar]"), null);
  assert.ok(rows[1].querySelector("svg"), "errored avatar falls back to the person icon");
});

test("a role change disables controls and a refusal preserves confirmed access", async (t) => {
  const response = deferred();
  const current = {
    ...ledger(),
    members: [
      { principal: "colleague", displayName: "Jesse Doe", role: "viewer" },
      { principal: "other", displayName: "Jessica Roe", role: "editor" },
    ],
  };
  const f = await fixture(t, (_url, options) =>
    options.method === "POST" ? response.promise : json(current),
  );
  await f.toggle();
  await f.manage();
  await flush();
  const role = () => f.container.querySelector('select[aria-label="Role for Jesse Doe"]');
  await choose(role(), "editor");
  assert.equal(role().disabled, true);
  const removes = [...f.container.querySelectorAll('button[aria-label^="Remove"]')];
  assert.equal(removes.length, 2);
  assert.ok(removes.every((button) => button.disabled));
  await act(() => response.resolve(json({ error: "Access changed. Try again." }, 409)));
  await flush();
  assert.equal(role().value, "viewer");
  assert.equal(role().disabled, false);
  assert.match(f.container.textContent, /Access changed/);
  assert.equal(
    f.container.querySelector("[data-sharing-row]").querySelector("select"),
    null,
    "owner row has no role select",
  );
});

for (const role of ["viewer", "commenter", "editor"]) {
  test(`a ${role} can share a link with an agent without seeing owner controls`, async (t) => {
    const current = {
      ...session(),
      canManageAccess: false,
      access: { canRead: true, role, revision: 1 },
    };
    let requests = 0;
    const f = await fixture(
      t,
      async () => {
        requests++;
        return json(ledger());
      },
      { current, inheritedProject: "Field notes" },
    );
    await f.toggle();
    await act(() => window.dispatchEvent(new dom.window.Event("focus")));
    await flush();
    assert.equal(requests, 0);
    assert.doesNotMatch(f.container.textContent, /Loading sharing settings/);
    assert.match(f.container.textContent, /Only the owner can add people/);
    assert.match(f.container.textContent, /People with access to Field notes/);
    assert.doesNotMatch(
      f.container.textContent,
      /Jesse Doe|Manage access|Link preview|Copy as Markdown/,
    );
    assert.match(f.container.textContent, /Paste this link into your agent/);
    assert.equal(f.container.querySelector(".share-agent a").getAttribute("href"), "/connect");
    assert.equal(f.container.querySelector(".share-heading span").textContent.toLowerCase(), role);
    assert.equal(f.container.querySelector('select[aria-label^="Role for"]'), null);
    assert.equal(f.container.querySelector(".member-picker"), null);
  });
}

test("unknown member roles are not editable", async (t) => {
  const f = await fixture(t, () =>
    json({
      ...ledger(),
      members: [{ principal: "future", displayName: "Future colleague", role: "future-role" }],
    }),
  );
  await f.toggle();
  await flush();
  await f.manage();
  assert.equal(f.container.querySelector('select[aria-label="Role for Future colleague"]'), null);
});

test("the agent guide adapts on open and falls back when grants are unavailable", async (t) => {
  const late = deferred();
  const replies = [
    late.promise,
    json({ agents: [{ id: "active" }] }),
    json({ agents: [{ id: "old", reconnect_recommended: true }] }),
    json({}, 404),
    json({ agents: [] }),
  ];
  let signal;
  const f = await fixture(t, () => json(ledger()), {
    grants: (options) => {
      signal = options.signal;
      return replies.shift();
    },
  });
  assert.equal(signal, undefined);
  await f.toggle();
  await f.toggle();
  assert.equal(signal.aborted, true);
  await f.toggle();
  await f.settle(late, json({ agents: [] }));
  const guide = () => f.container.querySelector('.share-agent a[href="/connect"]');
  assert.equal(guide().textContent, "Check agent setup");
  for (const label of ["Reconnect an agent", "setup instructions", "setup instructions"]) {
    await f.toggle();
    await f.toggle();
    assert.equal(guide().textContent, label);
    assert.match(f.container.textContent, /Paste this link/);
    assert.equal(f.container.querySelector('[role="alert"]'), null);
  }
});

const afterEmailPause = () => act(() => new Promise((resolve) => setTimeout(resolve, 680)));

test("an unmatched email looks up the org once, stays invitable, and survives visiting Manage access", async (t) => {
  const searches = [];
  const posts = [];
  const value = { ...organizationLedger(null), memberSearch: true };
  const f = await fixture(t, async (url, options) => {
    if (url === "/api/organization-members") {
      searches.push(JSON.parse(options.body));
      return json({ members: [] });
    }
    if (options.method === "POST") posts.push([url, JSON.parse(options.body)]);
    return json(
      posts.length
        ? {
            ...value,
            invites: [{ id: "invite", email: "alex@example.org", role: "viewer" }],
            access: { ...value.access, revision: 2 },
            receipt: { revision: 2 },
          }
        : value,
    );
  });
  await f.toggle();
  await typeName(f.container, "alx@example.org");
  await choose(f.container.querySelector(".member-picker-actions select"), "commenter");
  await typeName(f.container, "alex@example.org");
  await afterEmailPause();
  assert.deepEqual(searches, [{ organization_id: acme.id, email: "alex@example.org" }]);
  assert.equal(posts.length, 0);
  assert.match(
    f.container.textContent,
    /No email will be sent. Send them the link after you add them/,
  );
  await f.manage();
  const back = f.container.querySelector('[aria-label="Back to sharing"]');
  assert.equal(document.activeElement, back);
  await act(() => back.click());
  assert.equal(document.activeElement, f.container.querySelector(".share-access-entry"));
  assert.equal(pickerInput(f.container).value, "alex@example.org");
  await f.submit();
  await flush();
  assert.equal(posts.length, 1);
  assert.equal(posts[0][1].action, "invite");
  assert.equal(posts[0][1].email, "alex@example.org");
  assert.equal(posts[0][1].role, "commenter");
  assert.match(f.container.textContent, /Pending. Send them the link/);
  assert.equal(pickerInput(f.container).value, "");
});

test("a pasted colleague email shows the org member for direct sharing while keeping the invite warning", async (t) => {
  const searches = [];
  const posts = [];
  const value = { ...organizationLedger(null), memberSearch: true };
  const f = await fixture(t, async (url, options) => {
    if (url === "/api/organization-members") {
      searches.push(JSON.parse(options.body));
      return json({
        members: [{ id: "denis-1", name: "ddupeyron", image_url: null }],
      });
    }
    if (options.method === "POST") posts.push([url, JSON.parse(options.body)]);
    return json(
      posts.length
        ? {
            ...value,
            members: [{ principal: "user:kilo:denis-1", displayName: "ddupeyron", role: "viewer" }],
            access: { ...value.access, revision: 2 },
            receipt: { revision: 2 },
          }
        : value,
    );
  });
  await f.toggle();
  await typeName(f.container, "ddupeyron@anaconda.com");
  await afterEmailPause();
  assert.deepEqual(searches, [{ organization_id: acme.id, email: "ddupeyron@anaconda.com" }]);
  assert.match(f.container.textContent, /Pick a colleague above to share directly/);
  assert.match(f.container.textContent, /no email will be sent/i);
  const pick = f.container.querySelector(".member-picker-results button");
  assert.ok(pick, "colleague row renders for exact email match");
  await act(() => pick.click());
  await f.submit();
  await flush();
  assert.equal(posts.length, 1);
  assert.equal(posts[0][1].action, "grant_organization_member");
  assert.equal(posts[0][1].organization_id, acme.id);
  assert.equal(posts[0][1].member_id, "denis-1");
});

test("name-only sites explain a pasted email and never submit it", async (t) => {
  const calls = [];
  const f = await fixture(t, async (url, options) => {
    if (options.method === "POST") calls.push(url);
    return json({
      ...organizationLedger(null),
      memberSearch: true,
      emailInvitationsClaimable: false,
    });
  });
  await f.toggle();
  assert.equal(pickerInput(f.container).placeholder, "Search by name");
  await typeName(f.container, "alex@example.org");
  await afterPause();
  await f.submit();
  assert.deepEqual(calls, []);
  assert.match(f.container.textContent, /Search by name instead/);
  assert.equal(f.container.querySelector('button[type="submit"]'), null);
});

test("adding an existing member by email reports the immediate update", async (t) => {
  const f = await fixture(t, async (_url, options) =>
    json({
      ...ledger(options.method === "POST" ? 2 : 1),
      members: [{ principal: "pat", displayName: "Pat", role: "viewer", email: "pat@example.org" }],
    }),
  );
  await f.toggle();
  await f.typeEmail("pat@example.org");
  await f.submit();
  await flush();
  assert.match(f.container.textContent, /Access updated/);
  assert.doesNotMatch(f.container.textContent, /Pending/);
});

test("a clipboard retry succeeds independently of access errors", async (t) => {
  const before = Object.getOwnPropertyDescriptor(navigator, "clipboard");
  let failed = false;
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: {
      writeText: async () => {
        if (!failed) {
          failed = true;
          throw Error("clipboard denied");
        }
      },
    },
  });
  t.after(() => {
    if (before) Object.defineProperty(navigator, "clipboard", before);
    else delete navigator.clipboard;
  });
  const f = await fixture(t, async () => json({ error: "Sharing settings unavailable" }, 503), {
    current: session("1a160b47-6df1-4983-81eb-489ca5a26812"),
  });
  await f.toggle();
  const copy = f.container.querySelector('button[aria-label="Copy link"]');
  await act(async () => copy.click());
  assert.equal(failed, true);
  assert.match(f.container.textContent, /Could not copy the link/);
  await act(async () => copy.click());
  assert.doesNotMatch(f.container.textContent, /Could not copy the link/);
  assert.match(f.container.querySelector(".share-heading").textContent, /Link copied/);
  assert.match(f.container.textContent, /Retry sharing settings/);
});

test("an open collaborator panel starts fetching settings only after promotion", async (t) => {
  const current = { ...session(), canManageAccess: false };
  let reads = 0;
  const f = await fixture(
    t,
    async () => {
      reads++;
      return json(ledger());
    },
    { current },
  );
  await f.toggle();
  assert.equal(reads, 0);
  current.canManageAccess = true;
  await f.render();
  assert.equal(reads, 1);
  await f.manage();
  current.canManageAccess = false;
  await f.render();
  assert.equal(f.container.querySelector(".share-overview").hidden, false);
  assert.doesNotMatch(f.container.textContent, /account-a owner|Manage access/);
});

test("SharingControls shows inherited parent Pages to owners and parent-inherited note to collaborators", async (t) => {
  const parentId = "00000000-0000-4000-8000-0000000000bb";
  const f = await fixture(t, () =>
    json({
      ...ledger(),
      inheritedFrom: [
        {
          page_id: parentId,
          title: "Architecture Handbook",
          members: 2,
          invites: 0,
          domainView: { domain: "anaconda.com", role: "viewer" },
          organizationAccess: null,
        },
      ],
    }),
  );
  await f.toggle();
  await flush();
  assert.match(f.container.textContent, /Parent: Architecture Handbook/);
  await f.manage();
  assert.match(
    f.container.textContent,
    /Access granted here also applies to sub-pages under this Page/,
  );
  assert.match(
    f.container.textContent,
    /Inherited from Architecture Handbook \(anaconda\.com \(can view\) · 2 people\)/,
  );
  assert.equal(
    f.container.querySelector(`a[href="/p/${parentId}/Architecture-Handbook"]`)?.textContent,
    "Architecture Handbook",
  );

  const collab = {
    ...session(),
    canManageAccess: false,
    access: { canRead: true, role: "viewer", source: "parent", revision: 1 },
  };
  const g = await fixture(t, () => json(ledger()), { current: collab });
  await g.toggle();
  assert.match(g.container.textContent, /Your access is inherited from a parent Page/);
});

test("restricting a sub-page keeps showing the signed-in link its parent still gives", async (t) => {
  const inheritedFrom = [
    {
      page_id: "0b4d6e1c-2f3a-4b5c-8d7e-9f0a1b2c3d4e",
      title: "Trip plan",
      members: 0,
      invites: 0,
      domainView: null,
      organizationAccess: null,
      signedInLink: { role: "viewer" },
    },
  ];
  const f = await fixture(t, async (_url, options) =>
    // The host's answer to a change names no inherited sources.
    options.method === "POST"
      ? json({ ...ledger(2), signedInLink: null, receipt: { revision: 2 } })
      : json({ ...ledger(1), signedInLink: { role: "commenter" }, inheritedFrom }),
  );
  await f.toggle();
  await f.manage();
  await choose(linkSelect(f.container), "");
  await flush();
  assert.equal(linkSelect(f.container).value, "");
  assert.match(f.container.textContent, /Trip plan \(Anyone signed in \(can view\)\)/);
  assert.match(f.container.textContent, /plus people with the inherited access listed below/);
  assert.match(f.container.querySelector(".share-access-entry").textContent, /Parent: Trip plan/);
  assert.doesNotMatch(f.container.textContent, /Only you(?! and invited)/);
});

test("SharingControls tells the owner when inherited access could not be checked", async (t) => {
  const f = await fixture(t, () => json({ ...ledger(), inheritedFromUnavailable: true }));
  await f.toggle();
  await flush();
  await f.manage();
  assert.match(f.container.textContent, /Couldn't check access inherited from parent Pages/);
});
