import assert from "node:assert/strict";
import { test } from "node:test";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";

// Bundle so the shared panel under src/ resolves React from this workspace,
// as the Pages build does.
const require = createRequire(import.meta.url);
const bundle = await build({
  entryPoints: [fileURLToPath(new URL("./ProjectSharing.tsx", import.meta.url))],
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
const { ProjectSharing, projectSharingTransition: step } = await import(
  `data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].contents).toString("base64")}`
);

test("Project sharing transitions reject out-of-order completions and duplicate saves", () => {
  const states = ["idle", "loading", "ready", "saving", "failed"];
  const events = ["load", "save", "loaded", "failed"];
  for (const name of states)
    for (const type of events) {
      const state = { name, value: { revision: 1 } };
      const next = step(state, { type, value: { revision: 2 }, request: {}, error: "Denied" });
      const allowed =
        type === "load"
          ? !["loading", "saving"].includes(name)
          : type === "save"
            ? name === "ready"
            : ["loading", "saving"].includes(name);
      assert.equal(next === state, !allowed, `${name}/${type}`);
    }
});

test("owner shares Project by email with revision fencing; members never fetch the ACL", async () => {
  const dom = new JSDOM("<div id='root'></div>", { url: "http://localhost" });
  const saved = new Map();
  const copied = [];
  for (const [key, value] of Object.entries({
    window: dom.window,
    document: dom.window.document,
    location: dom.window.location,
    navigator: { clipboard: { writeText: async (value) => copied.push(value) } },
    IS_REACT_ACT_ENVIRONMENT: true,
  })) {
    saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { configurable: true, value });
  }
  const root = createRoot(document.getElementById("root"));
  const calls = [];
  const project = { project_id: "prj_3b160b47-6df1-4983-81eb-489ca5a26812", role: "owner" };
  const tool = async (name, args) => {
    calls.push([name, args]);
    return {
      revision: 4,
      members: { "account:member": { role: "viewer" }, removed: { role: "none" } },
      invites: [
        {
          id: "pending",
          email: "pending@example.com",
          role: "editor",
          expiresAt: Date.now() + 10000,
        },
        { id: "expired", email: "expired@example.com", role: "viewer", expiresAt: 1 },
      ],
    };
  };
  try {
    await act(async () =>
      root.render(
        createElement(ProjectSharing, {
          project,
          tool,
          session: { identity: { principal: "owner", displayName: "Kyle Kelley" } },
          open: true,
          onOpenChange() {},
        }),
      ),
    );
    assert.match(document.body.textContent, /No email is sent/);
    assert.ok(
      document.querySelector(".page-sharing-popover.project-sharing-panel"),
      "Project sharing uses the shell's viewport-constrained popover",
    );
    assert.equal(document.querySelector("input").type, "email");
    assert.equal(
      document.querySelector(".page-sharing > button").getAttribute("aria-haspopup"),
      "dialog",
    );
    await act(async () => document.querySelector('button[aria-label="Copy Project link"]').click());
    assert.equal(copied[0], `http://localhost/project/${project.project_id}`);
    assert.match(document.body.textContent, /Project link copied/);
    const rows = [...document.querySelectorAll("[data-sharing-row]")];
    assert.deepEqual(
      rows.map((row) => row.querySelector("strong").textContent),
      ["Kyle Kelley", "Account 79b9bdec", "p•••@example.com", "e•••@example.com"],
      "owner first, then members, then invites; emails masked until hover",
    );
    assert.doesNotMatch(document.body.textContent, /pending@example\.com/);
    assert.equal(rows[2].getAttribute("title"), null, "a masked row has no tooltip to leak it");
    assert.match(rows[2].textContent, /Can edit\s*Pending/);
    assert.match(rows[3].textContent, /Can view\s*Expired/);
    const rowProps = (node) =>
      node[Object.keys(node).find((key) => key.startsWith("__reactProps"))];
    await act(async () => rowProps(rows[2]).onPointerEnter());
    assert.equal(rows[2].querySelector("strong").textContent, "pending@example.com");
    await act(async () => rowProps(rows[2]).onPointerLeave());
    assert.equal(rows[2].querySelector("strong").textContent, "p•••@example.com");
    assert.equal(document.querySelector('select[aria-label="Role for removed"]'), null);
    assert.doesNotMatch(document.body.textContent, /removed:/);
    await act(async () =>
      document.querySelector('button[aria-label="Remove Account 79b9bdec"]').click(),
    );
    assert.equal(calls[1][0], "manage_project_access");
    assert.deepEqual(
      { ...calls[1][1], nonce: undefined },
      {
        project_id: project.project_id,
        action: "set_role",
        principal: "account:member",
        role: null,
        expected_revision: 4,
        nonce: undefined,
      },
    );
    assert.ok(calls[1][1].nonce);
    await act(async () =>
      document.querySelector('button[aria-label="Remove pending@example.com"]').click(),
    );
    assert.equal(calls.at(-1)[1].action, "revoke_invite");
    assert.equal(calls.at(-1)[1].invite_id, "pending");
    const input = document.querySelector("input");
    await act(async () => {
      Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, "value").set.call(
        input,
        "person@example.com",
      );
      input.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
    });
    // React's event delegation was loaded before jsdom; change through its
    // controlled handler as the other shell fixtures do.
    const props = input[Object.keys(input).find((key) => key.startsWith("__reactProps"))];
    await act(async () => props.onChange({ target: { value: "person@example.com" } }));
    await act(async () =>
      document
        .querySelector("form")
        .dispatchEvent(new dom.window.Event("submit", { bubbles: true, cancelable: true })),
    );
    assert.equal(calls.at(-1)[1].action, "invite");
    assert.equal(calls.at(-1)[1].email, "person@example.com");
    assert.equal(calls.at(-1)[1].principal, undefined);
    const beforeInvalid = calls.length;
    await act(async () => props.onChange({ target: { value: "not-an-email" } }));
    await act(async () =>
      document
        .querySelector("form")
        .dispatchEvent(new dom.window.Event("submit", { bubbles: true, cancelable: true })),
    );
    assert.equal(calls.length, beforeInvalid, "invalid email never reaches sharing API");
    const memberRole = document.querySelector('select[aria-label="Role for Account 79b9bdec"]');
    await act(async () => {
      memberRole.value = "commenter";
      memberRole.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
    });
    assert.equal(calls.at(-1)[1].action, "set_role");
    assert.equal(calls.at(-1)[1].principal, "account:member");
    assert.equal(calls.at(-1)[1].role, "commenter");
    await act(async () =>
      root.render(
        createElement(ProjectSharing, {
          key: "claimed",
          project,
          tool: async () => ({
            revision: 5,
            invites: [],
            members: {
              "account:claimed": { email: "person@example.com", role: "editor" },
            },
          }),
          open: true,
          onOpenChange() {},
        }),
      ),
    );
    assert.equal(document.querySelector('[aria-label="Pending access"]'), null);
    assert.ok(document.querySelector('select[aria-label="Role for person@example.com"]'));
    await act(async () =>
      root.render(
        createElement(ProjectSharing, {
          key: "failure",
          project,
          tool: async () => {
            throw new Error("Revision conflict: reload members");
          },
          open: true,
          onOpenChange() {},
        }),
      ),
    );
    assert.match(document.querySelector('[role="alert"]').textContent, /Revision conflict/);
    assert.equal(document.querySelector("input"), null, "failed authority cannot be reused");
    let resolve;
    const pending = new Promise((done) => {
      resolve = done;
    });
    await act(async () =>
      root.render(
        createElement(ProjectSharing, {
          key: "pending",
          project,
          tool: () => pending,
          open: true,
          onOpenChange() {},
        }),
      ),
    );
    const count = calls.length;
    await act(async () =>
      root.render(
        createElement(ProjectSharing, {
          key: "member",
          project: { ...project, role: "editor" },
          tool,
          open: true,
          onOpenChange() {},
        }),
      ),
    );
    assert.equal(calls.length, count);
    assert.equal(document.querySelector("input"), null);
    assert.doesNotMatch(document.body.textContent, /account:member/);
    assert.match(document.body.textContent, /Only the Project owner/);
    await act(async () => resolve({ revision: 9, members: { secret: { role: "editor" } } }));
    assert.doesNotMatch(document.body.textContent, /secret/);
    let dismissed = false;
    await act(async () =>
      root.render(
        createElement(ProjectSharing, {
          key: "outside",
          project: { ...project, role: "viewer" },
          tool,
          open: true,
          onOpenChange: (value) => {
            dismissed = !value;
          },
        }),
      ),
    );
    await act(async () =>
      document.body.dispatchEvent(new dom.window.Event("pointerdown", { bubbles: true })),
    );
    assert.equal(dismissed, true);
    await act(async () =>
      root.render(
        createElement(ProjectSharing, {
          key: "authority",
          project: { ...project, role: "unknown" },
          tool,
          open: true,
          onOpenChange() {},
        }),
      ),
    );
    assert.match(document.body.textContent, /Loading Project access/);
    assert.doesNotMatch(document.body.textContent, /Only the Project owner/);
    await act(async () =>
      root.render(
        createElement(ProjectSharing, {
          key: "authority",
          project,
          tool,
          open: true,
          onOpenChange() {},
        }),
      ),
    );
    const draftInput = document.querySelector("input");
    const draftProps =
      draftInput[Object.keys(draftInput).find((key) => key.startsWith("__reactProps"))];
    await act(async () => draftProps.onChange({ target: { value: "draft@example.com" } }));
    await act(async () =>
      root.render(
        createElement(ProjectSharing, {
          key: "authority",
          project: { ...project, title: "Fresh title" },
          tool,
          open: true,
          onOpenChange() {},
        }),
      ),
    );
    assert.equal(document.querySelector("input"), draftInput);
    assert.equal(draftInput.value, "draft@example.com");
  } finally {
    await act(async () => root.unmount());
    dom.window.close();
    for (const [key, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    }
  }
});

/** Renders the owner's Project panel against `tool` in a fresh document. */
async function ownerPanel(t, tool) {
  const dom = new JSDOM("<div id='root'></div>", { url: "http://localhost" });
  const saved = new Map();
  for (const [key, value] of Object.entries({
    window: dom.window,
    document: dom.window.document,
    location: dom.window.location,
    navigator: { clipboard: { writeText: async () => {} } },
    IS_REACT_ACT_ENVIRONMENT: true,
  })) {
    saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { configurable: true, value });
  }
  const root = createRoot(document.getElementById("root"));
  t.after(async () => {
    await act(async () => root.unmount());
    dom.window.close();
    for (const [key, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    }
  });
  await act(async () =>
    root.render(
      createElement(ProjectSharing, {
        project: { project_id: "prj_3b160b47-6df1-4983-81eb-489ca5a26812", role: "owner" },
        tool,
        session: { identity: { principal: "owner", displayName: "Owner" } },
        open: true,
        onOpenChange() {},
      }),
    ),
  );
  const choose = async (select, value) =>
    act(async () => {
      select.value = value;
      select.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
    });
  return { choose };
}

const acme = { id: "org-acme", name: "Acme Research" };
const projectLedger = (stored, { revision = 1, proof = "verified" } = {}) => ({
  revision,
  members: {},
  invites: [],
  organizationOptions: proof === "verified" ? [acme] : [],
  organizationProof: { [acme.id]: proof },
  organizationAccess: stored ? { ...acme, ...stored } : null,
  ...(stored && { organizationAccessOwnerVerified: proof === "verified" }),
});
const linkSelect = () => document.querySelector(".page-domain-sharing select");
const roleSelect = () => document.querySelector(".page-organization-role");

test("a Project's owner shares it with an organization, sets the role, and Restricted withdraws it", async (t) => {
  const calls = [];
  let current = projectLedger(null);
  const { choose } = await ownerPanel(t, async (name, args) => {
    calls.push([name, args]);
    if (name === "manage_project_access")
      current = projectLedger(args.organization_id ? { role: args.role } : null, {
        revision: current.revision + 1,
      });
    return current;
  });
  assert.deepEqual(
    [...linkSelect().options].map((option) => option.textContent),
    ["Restricted", "Anyone in Acme Research with the link"],
  );
  assert.equal(roleSelect(), null);
  await choose(linkSelect(), "org:org-acme");
  const [name, args] = calls.at(-1);
  assert.equal(name, "manage_project_access");
  assert.deepEqual(
    { ...args, nonce: undefined },
    {
      project_id: "prj_3b160b47-6df1-4983-81eb-489ca5a26812",
      action: "set_organization_access",
      organization_id: acme.id,
      role: "viewer",
      expected_revision: 1,
      nonce: undefined,
    },
  );
  assert.equal(linkSelect().value, "org:org-acme");
  assert.match(document.body.textContent, /Can view\. Members of Acme Research who sign in/);
  await choose(roleSelect(), "editor");
  assert.deepEqual(
    { action: calls.at(-1)[1].action, role: calls.at(-1)[1].role },
    { action: "set_organization_access", role: "editor" },
  );
  assert.match(document.body.textContent, /Can edit\. Members of Acme Research/);
  await choose(linkSelect(), "");
  assert.deepEqual(
    {
      action: calls.at(-1)[1].action,
      organization_id: calls.at(-1)[1].organization_id,
      expected_revision: calls.at(-1)[1].expected_revision,
    },
    { action: "set_organization_access", organization_id: null, expected_revision: 3 },
  );
  assert.equal(linkSelect().value, "");
  assert.equal(roleSelect(), null);
});

test("a Project organization the owner can no longer prove stays shared, with sign-in and Restricted", async (t) => {
  const calls = [];
  let current = projectLedger({ role: "commenter" }, { proof: "expired" });
  const { choose } = await ownerPanel(t, async (name, args) => {
    calls.push([name, args]);
    if (name === "manage_project_access")
      current = projectLedger(null, { revision: current.revision + 1, proof: "expired" });
    return current;
  });
  assert.equal(linkSelect().value, "org:org-acme");
  assert.equal(linkSelect().options[1].disabled, true);
  assert.equal(roleSelect().disabled, true);
  const note = document.querySelector(".page-domain-sharing-note");
  assert.match(note.textContent, /membership in Acme Research needs confirming/);
  assert.match(note.textContent, /Members of Acme Research can still open this Project/);
  const signIn = [...note.querySelectorAll("a")].find((a) => a.textContent === "Sign in again");
  assert.equal(signIn?.getAttribute("href"), "/api/auth/login");
  assert.equal(linkSelect().options[0].textContent, "Restricted");
  assert.equal(linkSelect().options[0].disabled, false);
  await choose(linkSelect(), "");
  const [name, args] = calls.at(-1);
  assert.equal(name, "manage_project_access");
  assert.deepEqual(
    { action: args.action, organization_id: args.organization_id, role: args.role },
    { action: "set_organization_access", organization_id: null, role: undefined },
  );
  assert.equal(args.expected_revision, 1);
});

test("a Project owner in no organization sees no link access row", async (t) => {
  await ownerPanel(t, async () => projectLedger(null, { proof: "missing" }));
  assert.equal(document.querySelector(".page-domain-sharing"), null);
});

test("a Project's owner adds a colleague found by name; the grant names only the picked id", async (t) => {
  const searches = [];
  t.mock.method(globalThis, "fetch", async (url, options) => {
    searches.push([String(url), JSON.parse(options.body)]);
    return Response.json({
      members: [{ id: "jesse-person", name: "Jesse Doe", image_url: null }],
    });
  });
  const calls = [];
  let current = { ...projectLedger(null), memberSearch: true };
  await ownerPanel(t, async (name, args) => {
    calls.push([name, args]);
    if (name === "manage_project_access")
      current = {
        ...current,
        revision: current.revision + 1,
        members: { "user:kilo:jesse-person": { role: args.role, displayName: "Jesse Doe" } },
      };
    return current;
  });
  const input = document.querySelector(".member-picker input");
  assert.ok(input, "the picker shows");
  // React DOM loaded before this test's DOM existed and doesn't see input
  // events here, so the change goes to the field's handler directly.
  const props = Object.entries(input).find(([key]) => key.startsWith("__reactProps$"))[1];
  await act(async () => props.onChange({ target: { value: "jes" } }));
  await act(() => new Promise((resolve) => setTimeout(resolve, 320)));
  assert.deepEqual(searches, [
    ["/api/organization-members", { organization_id: acme.id, query: "jes" }],
  ]);
  await act(async () => document.querySelector(".member-picker-results button").click());
  await act(() => new Promise((resolve) => setTimeout(resolve, 0)));
  const [name, args] = calls.at(-1);
  assert.equal(name, "manage_project_access");
  assert.deepEqual(
    { ...args, nonce: undefined },
    {
      project_id: "prj_3b160b47-6df1-4983-81eb-489ca5a26812",
      action: "grant_organization_member",
      organization_id: acme.id,
      member_id: "jesse-person",
      role: "viewer",
      expected_revision: 1,
      nonce: undefined,
    },
  );
  assert.match(document.body.textContent, /Jesse Doe/);
  assert.equal(document.querySelector(".member-picker input").value, "");
});

test("a Project owner without member search sees no picker", async (t) => {
  await ownerPanel(t, async () => ({ ...projectLedger(null), memberSearch: false }));
  assert.equal(document.querySelector(".member-picker"), null);
});

test("a Project owner sees the sign-in service's email invitation limitation", async (t) => {
  await ownerPanel(t, async () => ({
    ...projectLedger(null, { proof: "missing" }),
    emailInvitationsClaimable: false,
  }));
  assert.match(document.body.textContent, /Email invitations cannot be claimed here/);
  assert.doesNotMatch(document.body.textContent, /choose a role under Link access/);
  assert.ok(document.querySelector('input[type="email"]'));
});

test("Project sharing hides account IDs for unique named members and keeps them for duplicates and bare grants", async (t) => {
  const jeanId = "06006509-12e6-4071-8387-e5721df0beaa";
  const alexOne = "0a500000-0000-4000-8000-000000000001";
  const alexTwo = "0a500000-0000-4000-8000-000000000002";
  const bareId = "4dfe774d-a9a5-4bb0-a280-f2a64964f6c5";
  const ownerCollisionId = "0b500000-0000-4000-8000-000000000003";
  await ownerPanel(t, async () => ({
    ...projectLedger(null, { proof: "missing" }),
    members: {
      [`user:authsu:${jeanId}`]: { role: "editor", displayName: "Jean Du Plessis" },
      // Invalid/removed role must not trigger duplicate-name disambiguation.
      "user:authsu:removed": { role: "none", displayName: "Jean Du Plessis" },
      [`user:authsu:${alexOne}`]: { role: "viewer", displayName: "Alex" },
      [`user:authsu:${alexTwo}`]: { role: "commenter", displayName: "alex" },
      [`user:authsu:${ownerCollisionId}`]: { role: "viewer", displayName: "owner" },
      [`user:authsu:${bareId}`]: { role: "viewer" },
    },
  }));
  const rows = [...document.querySelectorAll("[data-sharing-row]")].slice(1);
  assert.deepEqual(
    rows.map((row) => [
      row.querySelector("[data-sharing-person] strong").textContent,
      row.querySelector("[data-sharing-person] span").textContent,
    ]),
    [
      ["Jean Du Plessis", ""],
      ["Alex", `Account ${alexOne}`],
      ["alex", `Account ${alexTwo}`],
      ["owner", `Account ${ownerCollisionId}`],
      [`Account ${bareId}`, ""],
    ],
  );
  const rowProps = (node) => node[Object.keys(node).find((key) => key.startsWith("__reactProps"))];
  await act(async () => rowProps(rows[0]).onPointerEnter());
  assert.equal(rows[0].getAttribute("title"), "Jean Du Plessis");
  assert.equal(
    rows[0].querySelector("select").getAttribute("aria-label"),
    "Role for Jean Du Plessis",
  );
  assert.equal(
    rows[0].querySelector("button").getAttribute("aria-label"),
    "Remove Jean Du Plessis",
  );
  assert.doesNotMatch(rows[0].innerHTML, /Account /);

  assert.equal(
    rows[1].querySelector("select").getAttribute("aria-label"),
    `Role for Alex, Account ${alexOne}`,
  );
  assert.equal(
    rows[1].querySelector("button").getAttribute("aria-label"),
    `Remove Alex, Account ${alexOne}`,
  );
  assert.equal(
    rows[2].querySelector("button").getAttribute("aria-label"),
    `Remove alex, Account ${alexTwo}`,
  );
  assert.equal(
    rows[3].querySelector("button").getAttribute("aria-label"),
    `Remove owner, Account ${ownerCollisionId}`,
  );
  assert.equal(
    rows[4].querySelector("button").getAttribute("aria-label"),
    `Remove Account ${bareId}`,
  );
});

test("Project sharing rows render profile pictures and fall back to the person icon on error or when absent", async (t) => {
  const ownerUrl = "https://avatars.example/owner.png";
  const memberUrl = "https://avatars.example/jesse.png";
  await ownerPanel(t, async () => ({
    revision: 2,
    owner: { principal: "user:kilo:owner", imageUrl: ownerUrl },
    members: {
      "user:kilo:jesse": { role: "editor", displayName: "Jesse Doe", imageUrl: memberUrl },
      "user:kilo:nophoto": { role: "viewer", displayName: "No Photo" },
    },
    invites: [],
  }));
  const rows = [...document.querySelectorAll("[data-sharing-row]")];
  assert.equal(rows.length, 3);
  const ownerImg = rows[0].querySelector("img[data-sharing-avatar]");
  const memberImg = rows[1].querySelector("img[data-sharing-avatar]");
  assert.equal(ownerImg?.getAttribute("src"), ownerUrl);
  assert.equal(ownerImg?.getAttribute("referrerpolicy"), "no-referrer");
  assert.equal(memberImg?.getAttribute("src"), memberUrl);
  assert.equal(rows[2].querySelector("img[data-sharing-avatar]"), null);
  assert.ok(rows[2].querySelector("svg"), "absent imageUrl renders the fallback icon");

  const reactProps = Object.entries(memberImg).find(([key]) => key.startsWith("__reactProps$"))[1];
  await act(async () => reactProps.onError());
  assert.equal(rows[1].querySelector("img[data-sharing-avatar]"), null);
  assert.ok(rows[1].querySelector("svg"), "errored avatar falls back to the person icon");
});

test("Project sharing copies the link with the session title's slug, falling back to project title and address slug", async (t) => {
  const projectId = "prj_3b160b47-6df1-4983-81eb-489ca5a26812";
  const dom = new JSDOM("<div id='root'></div>", {
    url: `http://localhost/project/${projectId}/From-address?thread=t1#goals`,
  });
  const saved = new Map();
  const copied = [];
  for (const [key, value] of Object.entries({
    window: dom.window,
    document: dom.window.document,
    location: dom.window.location,
    navigator: { clipboard: { writeText: async (value) => copied.push(value) } },
    IS_REACT_ACT_ENVIRONMENT: true,
  })) {
    saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { configurable: true, value });
  }
  const root = createRoot(document.getElementById("root"));
  t.after(async () => {
    await act(async () => root.unmount());
    dom.window.close();
    for (const [key, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    }
  });
  const tool = async () => ({ revision: 1, members: {}, invites: [] });
  const renderAndCopy = async (project, session) => {
    await act(async () =>
      root.render(
        createElement(ProjectSharing, {
          project: { project_id: projectId, role: "owner", ...project },
          tool,
          session,
          open: true,
          onOpenChange() {},
        }),
      ),
    );
    await act(async () => document.querySelector('button[aria-label="Copy Project link"]').click());
  };
  await renderAndCopy(
    { title: "Catalog title" },
    { identity: { principal: "owner" }, doc: { title: "Live doc title" }, hidden: false },
  );
  await renderAndCopy(
    { title: "Catalog title" },
    { identity: { principal: "owner" }, doc: { title: "Hidden title" }, hidden: true },
  );
  await renderAndCopy({ title: "日本語" }, { identity: { principal: "owner" } });
  assert.deepEqual(copied, [
    `http://localhost/project/${projectId}/Live-doc-title`,
    `http://localhost/project/${projectId}/Catalog-title`,
    `http://localhost/project/${projectId}/From-address`,
  ]);
});

test("Project owner with a session pageId can open Link preview; closing or switching Projects resets it", async (t) => {
  const dom = new JSDOM("<div id='root'></div>", { url: "http://localhost" });
  const saved = new Map();
  for (const [key, value] of Object.entries({
    window: dom.window,
    document: dom.window.document,
    location: dom.window.location,
    navigator: { clipboard: { writeText: async () => {} } },
    IS_REACT_ACT_ENVIRONMENT: true,
  })) {
    saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { configurable: true, value });
  }
  const root = createRoot(document.getElementById("root"));
  t.after(async () => {
    await act(async () => root.unmount());
    dom.window.close();
    for (const [key, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    }
  });
  const projectA = { project_id: "prj_3b160b47-6df1-4983-81eb-489ca5a26812", role: "owner" };
  const projectB = { project_id: "prj_9b160b47-6df1-4983-81eb-489ca5a26899", role: "owner" };
  const pageId = "12345678-1234-4123-8123-123456789abc";
  const fetches = [];
  t.mock.method(globalThis, "fetch", async (url) => {
    fetches.push(String(url));
    return Response.json({
      revision: 3,
      snapshot: {
        title: "Published Project",
        description: "Summary",
        author: "",
        asset_id: "a".repeat(64),
        cover: null,
        layout: "caption",
        published_at: "2026-11-14T12:00:00Z",
      },
    });
  });
  const tool = async () => ({ revision: 1, members: {}, invites: [] });
  const session = {
    pageId,
    snapshot: () => ({ title: "Project Title" }),
    identity: { principal: "owner", displayName: "Owner" },
  };
  const render = (props) =>
    act(async () => {
      root.render(
        createElement(ProjectSharing, {
          project: projectA,
          tool,
          session,
          open: true,
          onOpenChange() {},
          ...props,
        }),
      );
      await new Promise((resolve) => setTimeout(resolve, 20));
    });

  await render({});
  const entry = document.querySelector("button.page-preview-entry");
  assert.ok(entry, "owner with session.pageId sees the Link preview entry");
  assert.match(entry.textContent, /Link preview/);

  await act(async () => {
    entry.click();
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
  assert.deepEqual(fetches, [
    `/api/link-preview?page=${pageId}`,
    `/api/link-preview?page=${pageId}`,
  ]);
  assert.equal(
    document.querySelector("img[alt='Currently published preview']")?.getAttribute("src"),
    `/project/${projectA.project_id}/preview.png?v=3`,
  );
  assert.equal(
    document.querySelector("a[aria-label='Open published image']")?.getAttribute("href"),
    `/project/${projectA.project_id}/preview.png?v=3`,
  );

  // Back returns to the sharing panel.
  await act(async () => {
    document.querySelector("button[aria-label='Back to sharing']").click();
  });
  assert.ok(document.querySelector("button.page-preview-entry"));

  // Reopen Link preview, then close and reopen Share -> resets to sharing panel.
  await act(async () => {
    document.querySelector("button.page-preview-entry").click();
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
  assert.ok(document.querySelector(".published-preview"));
  await render({ open: false });
  await render({ open: true });
  assert.equal(document.querySelector(".published-preview"), null);
  assert.ok(document.querySelector("button.page-preview-entry"));

  // Reopen Link preview, then switch Projects -> resets to sharing panel.
  await act(async () => {
    document.querySelector("button.page-preview-entry").click();
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
  assert.ok(document.querySelector(".published-preview"));
  await render({ project: projectB });
  assert.equal(document.querySelector(".published-preview"), null);
  assert.ok(document.querySelector("button.page-preview-entry"));

  // Non-owners, missing pageId, and failed ACL loads never show Link preview.
  await render({ project: { ...projectA, role: "editor" } });
  assert.equal(document.querySelector("button.page-preview-entry"), null);
  await render({ session: { identity: { principal: "owner", displayName: "Owner" } } });
  assert.equal(document.querySelector("button.page-preview-entry"), null);
  await render({
    key: "failed-preview",
    tool: async () => {
      throw new Error("Load failed");
    },
  });
  assert.equal(document.querySelector("button.page-preview-entry"), null);
});
