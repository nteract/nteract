import assert from "node:assert/strict";
import { test } from "node:test";
import { JSDOM } from "jsdom";
import { followAppLinks } from "./app-links.ts";

const id = "1a160b47-6df1-4983-81eb-489ca5a26812";
const other = "2b160b47-6df1-4983-81eb-489ca5a26812";
const project = `prj_${id}`;
const image = "a".repeat(64);

/** Click the link in `html` at `path`; answers what the app was asked to
 * follow and whether the browser's own navigation was stopped. */
function click(html, { path = `/p/${id}`, init = {}, before, take = true } = {}) {
  const { window } = new JSDOM(`<!doctype html><body>${html}</body>`, {
    url: `https://pages.example${path}`,
  });
  const followed = [];
  const stop = followAppLinks((link) => {
    followed.push(link);
    return take;
  }, window.document);
  const link = window.document.querySelector("a");
  before?.(link);
  const event = new window.MouseEvent("click", {
    bubbles: true,
    cancelable: true,
    button: 0,
    ...init,
  });
  // jsdom can't navigate, so the last listener stops what the app left.
  let taken;
  window.addEventListener("click", (last) => {
    taken = last.defaultPrevented;
    last.preventDefault();
  });
  (link.querySelector("b") ?? link).dispatchEvent(event);
  stop();
  window.close();
  return { followed, taken };
}
const document = (route, rest = {}) => ({
  kind: "document",
  route: { slug: null, ...route },
  anchor: null,
  thread: null,
  item: null,
  ...rest,
});
const page = { kind: "page", pageId: other, path: `/p/${other}` };
const projectDocument = {
  kind: "project",
  projectId: project,
  path: `/project/${project}?doc=1`,
  document: true,
};

test("a plain link to any screen moves in place, with its query and heading", () => {
  const rows = [
    [`/p/${other}`, document(page)],
    [`/p/${other}/Plan`, document({ ...page, slug: "Plan" })],
    [`https://pages.example/p/${other}#goals`, document(page, { anchor: "goals" })],
    [`/p/${other}?thread=t1`, document(page, { thread: "t1" })],
    [`/p/${id}?thread=t1`, document({ ...page, pageId: id, path: `/p/${id}` }, { thread: "t1" })],
    [`/p/${other}?view=sales`, document(page, { item: { kind: "view", id: "sales" } })],
    [`/p/${other}?image=${image}`, document(page, { item: { kind: "image", id: image } })],
    [`/project/${project}?doc=1`, document(projectDocument)],
    [`/project/${project}/Plan?doc=1`, document({ ...projectDocument, slug: "Plan" })],
    [`/project/${project}#goals`, document(projectDocument, { anchor: "goals" })],
    [`/project/${project}?thread=t1`, document(projectDocument, { thread: "t1" })],
    ["#plan", { kind: "section", anchor: "plan" }],
    [`/p/${id}#plan`, { kind: "section", anchor: "plan" }],
    [`/p/${id}`, { kind: "section", anchor: null }],
  ];
  for (const [href, expected] of rows) {
    const { followed, taken } = click(`<a href="${href}"><b>go</b></a>`);
    assert.deepEqual(followed, [expected], href);
    assert.equal(taken, true, href);
  }
  for (const [href, path] of [
    ["/", "/"],
    ["/?q=plan", "/?q=plan"],
    ["/pages?sort=title", "/?sort=title"],
    ["/projects", "/"],
    [`/project/${project}`, `/project/${project}`],
    [`/project/${project}/Plan?sort=title`, `/project/${project}?sort=title`],
    [`/?project=${project}`, `/project/${project}`],
    ["/inbox?view=open", "/inbox?view=open"],
    ["/trash", "/trash"],
  ]) {
    const { followed, taken } = click(`<a href="${href}">go</a>`);
    assert.equal(followed[0]?.kind, "index", href);
    assert.equal(followed[0].route.path, path);
    assert.equal(taken, true);
  }
});

test("a Project's bare address is its listing, in Page content and on its own document", () => {
  const listing = (path) => click(`<a href="/project/${project}">go</a>`, { path }).followed;
  for (const path of [`/p/${id}`, `/project/${project}?doc=1`, `/project/${project}#goals`]) {
    const [link] = listing(path);
    assert.equal(link.kind, "index", path);
    assert.equal(link.route.library.projectId, project, path);
  }
  const { followed, taken } = click(
    `<section data-block-id="a"><a href="/project/${project}/Plan" target="_blank">go</a></section>`,
  );
  assert.equal(followed[0]?.kind, "index", "a Project link in Page content opens in place");
  assert.equal(followed[0].route.slug, "Plan");
  assert.equal(taken, true);
});

test("a heading link on a Project's listing opens the Project's document there", () => {
  for (const href of ["#goals", `/project/${project}#goals`])
    assert.deepEqual(
      click(`<a href="${href}">go</a>`, { path: `/project/${project}` }).followed,
      [document(projectDocument, { anchor: "goals" })],
      href,
    );
  assert.deepEqual(
    click(`<a href="#goals">go</a>`, { path: `/project/${project}?doc=1` }).followed,
    [{ kind: "section", anchor: "goals" }],
  );
});

test("a bare fragment doesn't ask for the thread the address already names", () => {
  assert.deepEqual(click(`<a href="#plan">go</a>`, { path: `/p/${id}?thread=t1` }).followed, [
    { kind: "section", anchor: "plan" },
  ]);
});

const SKIPPED = {
  "a command click": { init: { metaKey: true } },
  "a control click": { init: { ctrlKey: true } },
  "a shift click": { init: { shiftKey: true } },
  "an option click": { init: { altKey: true } },
  "a middle click": { init: { button: 1 } },
  "a link its own handler took": {
    before: (link) => link.addEventListener("click", (event) => event.preventDefault()),
    taken: true,
  },
  "a new tab": { html: `<a href="/p/${other}" target="_blank">go</a>` },
  "a comment's link": {
    html: `<div class="comment-thread"><a href="/p/${other}" target="_blank">go</a></div>`,
  },
  "a named frame": { html: `<a href="/p/${other}" target="side">go</a>` },
  "a download": { html: `<a href="/p/${other}" download>go</a>` },
  "an embedded view": {
    html: `<section data-block-id="a"><div class="wordgard-widget"><a href="/p/${other}">go</a></div></section>`,
  },
  "a link in text being edited": {
    html: `<section data-block-id="a"><div contenteditable="true"><a href="/p/${other}">go</a></div></section>`,
  },
  "a chit in text being edited": {
    html: `<section data-block-id="a"><div contenteditable="true"><a contenteditable="false" href="/p/${other}">go</a></div></section>`,
  },
  "a library link in Page content": {
    html: `<section data-block-id="a"><a href="/projects" target="_blank">go</a></section>`,
  },
};
for (const href of [
  "https://elsewhere.example/",
  `https://elsewhere.example/p/${other}`,
  `https://someone@pages.example/p/${other}`,
  "mailto:someone@example.com",
  "javascript:alert(1)",
  "",
  "/connect",
  "/llms.txt",
  "/llms/views.txt",
  "/api/auth/login?return_to=%2F",
  "/api/auth/logout",
  "/render/abc",
  "/plugin/install.sh",
  "/app.js",
  `/p/${other}/meta.json`,
  "/p/not-a-page",
  "/nowhere",
])
  SKIPPED[`the address "${href}"`] = { html: `<a href="${href}">go</a>` };

for (const [
  name,
  { html = `<a href="/p/${other}">go</a>`, taken = false, ...rest },
] of Object.entries(SKIPPED))
  test(`the browser keeps ${name}`, () => {
    assert.deepEqual(click(html, rest), { followed: [], taken });
  });

test("a fragment on a screen that isn't a document is the browser's scroll", () => {
  for (const [path, href] of [
    ["/", "#"],
    ["/projects", "#main"],
    ["/pages?q=a", "/pages?q=a#top"],
  ])
    assert.deepEqual(click(`<a href="${href}">go</a>`, { path }), { followed: [], taken: false });
});

test("read-only Page content opens this app's documents in place despite its new-tab links", () => {
  for (const html of [
    `<section data-block-id="a"><div contenteditable="false"><a href="/p/${other}" target="_blank">go</a></div></section>`,
    `<div class="link-popover"><a href="/p/${other}" target="_blank">go</a></div>`,
  ])
    assert.deepEqual(click(html), { followed: [document(page)], taken: true });
});

test("a link the app declines loads as usual", () => {
  assert.equal(click(`<a href="/p/${other}">go</a>`, { take: false }).taken, false);
});
