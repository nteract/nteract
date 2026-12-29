import assert from "node:assert/strict";
import { test } from "node:test";
import {
  copyLinkPath,
  isPageSlug,
  pagePath,
  pageSlugWords,
  pageTitleSlug,
  pageLinkPath,
  pageUrl,
  projectPath,
  projectLinkPath,
  projectUrl,
  projectThreadUrl,
  sameScrollAddress,
  readPageRoute,
  shownThread,
  writePageRoute,
  writeRoute,
  readScrollFrom,
  rememberScroll,
  savedScroll,
  SCROLL_STATE_KEY,
  isIndexRoute,
  clampPagesQuery,
  normalizePagesQuery,
  PAGES_QUERY_MAX,
  INBOX_PATH,
  TRASH_PATH,
  INBOX_VIEWS,
  inboxPath,
  normalizeInboxView,
  isPlainNavigation,
  mergePageListings,
  LIBRARY_DEFAULTS,
  LIBRARY_SORTS,
  defaultLibraryGroup,
  groupApplies,
  isLibraryRoute,
  isProjectDocumentRoute,
  libraryPath,
  libraryRequest,
  normalizeLibraryView,
  sameLibraryRequest,
  NO_PROJECT,
  projectDocumentPath,
  focusDocumentId,
} from "../shared/routes.ts";
const id = "1a160b47-6df1-4983-81eb-489ca5a26812";
test("canonical and existing shared Page links resolve to the same document", () => {
  const expected = { kind: "page", pageId: id, path: `/p/${id}`, slug: null };
  assert.deepEqual(readPageRoute(`/p/${id}`), expected);
  assert.deepEqual(readPageRoute(`/?page=${id}`), expected);
  assert.deepEqual(readPageRoute(`/p/${id}/`), expected);
  assert.deepEqual(readPageRoute("/"), { kind: "home", library: LIBRARY_DEFAULTS, path: "/" });
  for (const path of ["/p/nope", "/p/", "/p/" + id + "/other/more", "/missing", "/?page=bad"])
    assert.equal(readPageRoute(path).kind, "missing");
  assert.throws(() => pagePath("../api/auth/logout"), /Invalid Page/);
});
test("a slug after a Page id opens the same Page and stays out of its canonical path", () => {
  const page = (slug) => ({ kind: "page", pageId: id, path: `/p/${id}`, slug });
  for (const [path, slug] of [
    [`/p/${id}/My-Dashboard`, "My-Dashboard"],
    [`/p/${id}/My-Dashboard/`, "My-Dashboard"],
    [`/p/${id}/My-Dashboard#q3-goals`, "My-Dashboard"],
    [`/p/${id}/My-Dashboard?x=1`, "My-Dashboard"],
    [`/p/${id}/q3_plan`, "q3_plan"],
    [`/p/${id}/2026`, "2026"],
    [`/p/${id}/${"a".repeat(80)}`, "a".repeat(80)],
    [`https://pages.example/p/${id}/Notes`, "Notes"],
  ])
    assert.deepEqual(readPageRoute(path), page(slug), path);
  // The old Page forms are unchanged and carry none.
  assert.deepEqual(readPageRoute(`/?page=${id}`), page(null));
  assert.deepEqual(readPageRoute(`/p/${id}`), page(null));
  assert.equal(readPageRoute(`/project/sp_${id}`).kind, "missing");
  assert.equal(readPageRoute(`/s/sp_${id}`).kind, "missing");
});
test("a slug outside the grammar, or a reserved one, is not a Page route", () => {
  for (const slug of [
    "view",
    "View",
    "VIEW",
    "meta.json",
    "card.json",
    "My.Dashboard",
    "a".repeat(81),
    "-",
    "_-_",
    "My%20Dashboard",
    "%3Cscript%3E",
    "%3Cscript%3Ealert(1)%3C%2Fscript%3E",
    "caf%C3%A9",
    "a~b",
    "a+b",
    "a'b",
    "a&b",
    "a=b",
    "(x)",
  ]) {
    assert.equal(readPageRoute(`/p/${id}/${slug}`).kind, "missing", slug);
    assert.equal(isPageSlug(slug), false, slug);
  }
  // A literal space, quote or angle bracket arrives percent-encoded.
  for (const raw of ["<script>", "a b", 'a"b', "x<y"])
    assert.equal(readPageRoute(`/p/${id}/${raw}`).kind, "missing", raw);
  for (const slug of [null, undefined, "", 5, {}]) assert.equal(isPageSlug(slug), false);
});
test("a slug reads as words: separators become one space, nothing else changes", () => {
  assert.equal(pageSlugWords("My-Dashboard"), "My Dashboard");
  assert.equal(pageSlugWords("q3_plan--v2"), "q3 plan v2");
  assert.equal(pageSlugWords("-_Lead-and-trail_-"), "Lead and trail");
  assert.equal(pageSlugWords("ALLCAPS"), "ALLCAPS");
  assert.equal(pageSlugWords("2026"), "2026");
});
test("pagePath builds a slugged link that reads back as the same Page", () => {
  assert.equal(pagePath(id, "My-Dashboard"), `/p/${id}/My-Dashboard`);
  assert.equal(pagePath(id, null), `/p/${id}`);
  assert.equal(pagePath(id), `/p/${id}`);
  for (const slug of ["My-Dashboard", "q3_plan", "x"]) {
    const route = readPageRoute(pagePath(id, slug));
    assert.deepEqual(route, { kind: "page", pageId: id, path: `/p/${id}`, slug });
    assert.equal(pagePath(route.pageId, route.slug), pagePath(id, slug));
  }
  for (const slug of ["view", "a.b", "", "a/b"])
    assert.throws(() => pagePath(id, slug), /Invalid Page slug/, slug);
});
test("a title gives the slug a reader would type for it, or none", () => {
  const cases = [
    ["Quarterly plan", "Quarterly-plan"],
    ["Q3: Plan / Review (draft)", "Q3-Plan-Review-draft"],
    ["Café crème brûlée", "Cafe-creme-brulee"],
    ["Ångström Über naïve", "Angstrom-Uber-naive"],
    ["ﬁnal ½ report", "final-1-2-report"],
    ["🚀 Launch day 🎉", "Launch-day"],
    ["  --Leading and trailing--  ", "Leading-and-trailing"],
    ["snake_case_title", "snake-case-title"],
    ["MixedCase API", "MixedCase-API"],
    ["2026", "2026"],
    ["東京 2026 計画", "2026"],
    ["日本語のタイトル", null],
    ["Привет мир", null],
    ["🚀🎉", null],
    ["", null],
    ["   ", null],
    ["view", null],
    ["View", null],
    ["  VIEW! ", null],
    ["views", "views"],
    [null, null],
    [undefined, null],
    [42, null],
  ];
  for (const [title, slug] of cases) {
    assert.equal(pageTitleSlug(title), slug, JSON.stringify(title));
    if (slug !== null) assert.equal(isPageSlug(slug), true, slug);
  }
});
test("a long title's slug stops at 80 characters, at a word boundary when one is near", () => {
  // Words end exactly at the cap: the whole of them, no trailing separator.
  const exact = `${"a".repeat(39)} ${"b".repeat(40)} tail`;
  assert.equal(pageTitleSlug(exact), `${"a".repeat(39)}-${"b".repeat(40)}`);
  // A word crosses the cap: the slug ends at the last separator before it.
  const words = Array.from({ length: 20 }, (_, index) => `word${index}`).join(" ");
  const slug = pageTitleSlug(words);
  assert.ok(slug.length <= 80, slug);
  assert.ok(`${words.replaceAll(" ", "-")}-`.startsWith(`${slug}-`), slug);
  assert.ok(slug.length > 80 - 24, slug);
  // One long word: cut at the cap.
  assert.equal(pageTitleSlug("x".repeat(200)), "x".repeat(80));
  // A separator early on and none near the cap: cut at the cap, never at
  // the early one.
  assert.equal(pageTitleSlug(`ab ${"y".repeat(200)}`), `ab-${"y".repeat(77)}`);
  // A separator right at the cut never leaves a trailing `-`.
  const edge = pageTitleSlug(`${"z".repeat(79)} ${"q".repeat(10)}`);
  assert.equal(edge, "z".repeat(79));
  for (const title of [exact, words, `${"m".repeat(79)}--${"n".repeat(30)}`]) {
    const cut = pageTitleSlug(title);
    assert.ok(cut.length <= 80 && !cut.endsWith("-") && isPageSlug(cut), cut);
  }
});
test("a Page link carries its title's slug when the title gives one", () => {
  assert.equal(pageLinkPath({ page_id: id, title: "Launch plan" }), `/p/${id}/Launch-plan`);
  for (const title of [undefined, null, "", "日本語", "view"])
    assert.equal(pageLinkPath({ page_id: id, title }), `/p/${id}`, String(title));
  assert.equal(
    pageUrl("https://pages.example", { page_id: id, title: "Launch plan" }),
    `https://pages.example/p/${id}/Launch-plan`,
  );
  assert.equal(pageUrl("https://pages.example", { page_id: id }), `https://pages.example/p/${id}`);
  // The link reads back as the same Page.
  const route = readPageRoute(pageLinkPath({ page_id: id, title: "Launch plan" }));
  assert.equal(route.pageId, id);
  assert.equal(route.path, `/p/${id}`);
  assert.throws(() => pageLinkPath({ page_id: "nope", title: "x" }), /Invalid Page ID/);
});
test("a push carries the slug its caller gives; a replace keeps the shown one unless given", () => {
  const calls = [];
  const location = {
    pathname: `/p/${id}/Shown`,
    search: "",
    hash: "",
    get href() {
      return `https://pages.example${this.pathname}${this.search}${this.hash}`;
    },
  };
  const history = {
    state: null,
    pushState: (state, _, path) => calls.push(["push", path]),
    replaceState: (state, _, path) => calls.push(["replace", path]),
  };
  const other = "2b160b47-6df1-4983-81eb-489ca5a26812";
  writePageRoute(other, { history, location, slug: "Launch-plan" });
  writePageRoute(other, { history, location });
  writePageRoute(id, { history, location, replace: true, slug: "Renamed" });
  writePageRoute(`prj_${id}`, { history, location, slug: "Project-plan" });
  assert.deepEqual(calls, [
    ["push", `/p/${other}/Launch-plan`],
    ["push", `/p/${other}`],
    ["replace", `/p/${id}/Renamed`],
    ["push", `/project/prj_${id}/Project-plan?doc=1`],
  ]);
});
test("a copied link carries the title's slug, and falls back to the address's", () => {
  const other = "2b160b47-6df1-4983-81eb-489ca5a26812";
  const at = (path) => `https://pages.example${path}`;
  assert.equal(copyLinkPath(id, at(`/p/${id}`), "Quarterly plan"), `/p/${id}/Quarterly-plan`);
  // The title wins over a different slug the address shows.
  assert.equal(copyLinkPath(id, at(`/p/${id}/Old-name#goals`), "New name"), `/p/${id}/New-name`);
  // A title with no slug keeps the address's slug for the same Page.
  assert.equal(copyLinkPath(id, at(`/p/${id}/Old-name`), "日本語"), `/p/${id}/Old-name`);
  assert.equal(copyLinkPath(id, at(`/p/${id}/Old-name`), ""), `/p/${id}/Old-name`);
  assert.equal(copyLinkPath(id, at(`/p/${other}/Old-name`), "view"), `/p/${id}`);
  // A Project link carries its title's slug, and falls back to its own address's slug.
  assert.equal(
    copyLinkPath(`prj_${id}`, at(`/p/${id}`), "Quarterly plan"),
    `/project/prj_${id}/Quarterly-plan`,
  );
  assert.equal(
    copyLinkPath(`prj_${id}`, at(`/project/prj_${id}/Old-name#goals`), "New name"),
    `/project/prj_${id}/New-name`,
  );
  assert.equal(
    copyLinkPath(`prj_${id}`, at(`/project/prj_${id}/Old-name`), "日本語"),
    `/project/prj_${id}/Old-name`,
  );
  assert.equal(copyLinkPath(`prj_${id}`, at(`/s/prj_${id}/Old-name`), ""), `/project/prj_${id}`);
  assert.equal(
    copyLinkPath(`prj_${id}`, at(`/project/prj_${other}/Old-name`), "view"),
    `/project/prj_${id}`,
  );
});
test("a copied link without a title keeps the slug the address shows for that Page or Project", () => {
  const other = "2b160b47-6df1-4983-81eb-489ca5a26812";
  const at = (path) => `https://pages.example${path}`;
  assert.equal(copyLinkPath(id, at(`/p/${id}`)), `/p/${id}`);
  assert.equal(copyLinkPath(id, at(`/p/${id}/My-Dashboard#goals`)), `/p/${id}/My-Dashboard`);
  assert.equal(copyLinkPath(id, at(`/p/${id}/My-Dashboard/`)), `/p/${id}/My-Dashboard`);
  assert.equal(copyLinkPath(id, at(`/p/${other}/My-Dashboard`)), `/p/${id}`);
  // An address outside the grammar is no Page route and lends no slug.
  assert.equal(copyLinkPath(id, at(`/p/${id}/My.Dashboard`)), `/p/${id}`);
  assert.equal(copyLinkPath(id, at(`/p/${id}/%3Cscript%3E`)), `/p/${id}`);
  assert.equal(copyLinkPath(id, at("/")), `/p/${id}`);
  assert.equal(copyLinkPath(`prj_${id}`, at(`/p/${id}/My-Dashboard`)), `/project/prj_${id}`);
  assert.equal(
    copyLinkPath(`prj_${id}`, at(`/project/prj_${id}/My-Project#goals`)),
    `/project/prj_${id}/My-Project`,
  );
  assert.equal(
    copyLinkPath(`prj_${id}`, at(`/project/prj_${id}/My-Project/`)),
    `/project/prj_${id}/My-Project`,
  );
  assert.equal(copyLinkPath(`prj_${id}`, at(`/s/prj_${id}/My-Project/`)), `/project/prj_${id}`);
  assert.equal(
    copyLinkPath(`prj_${id}`, at(`/project/prj_${other}/My-Project`)),
    `/project/prj_${id}`,
  );
  assert.equal(
    copyLinkPath(`prj_${id}`, at(`/project/prj_${id}/My.Project`)),
    `/project/prj_${id}`,
  );
});
test("a replace keeps the slug the address shows for the same Page; a push or another Page drops it", () => {
  const calls = [];
  const location = {};
  const at = (path) => {
    const url = new URL(path, "https://pages.example");
    Object.assign(location, {
      href: url.href,
      pathname: url.pathname,
      search: url.search,
      hash: url.hash,
    });
  };
  const history = Object.fromEntries(
    ["pushState", "replaceState"].map((method) => [
      method,
      (state, _, path) => {
        calls.push({ method, path });
        at(path);
      },
    ]),
  );
  const other = "2b160b47-6df1-4983-81eb-489ca5a26812";
  at(`/p/${id}/My-Dashboard#goals`);
  // Opening the Page the address names rewrites nothing: slug and fragment stay.
  writePageRoute(id, { history, location, replace: true });
  at(`/p/${id}/My-Dashboard/`);
  writePageRoute(id, { history, location, replace: true });
  // An anchor written in place keeps the slug.
  writePageRoute(id, { history, location, replace: true, anchor: "risks" });
  // Another Page, and a new visit, start without it. A replace keeps the
  // visit's fragment as it always does.
  writePageRoute(other, { history, location, replace: true });
  at(`/p/${id}/My-Dashboard`);
  writePageRoute(id, { history, location });
  assert.deepEqual(calls, [
    { method: "replaceState", path: `/p/${id}/My-Dashboard` },
    { method: "replaceState", path: `/p/${id}/My-Dashboard#risks` },
    { method: "replaceState", path: `/p/${other}#risks` },
    { method: "pushState", path: `/p/${id}` },
  ]);
});
test("a Page's address keeps the thread it shows, like its fragment; a copied link never carries it", () => {
  const calls = [];
  const location = {};
  const at = (path) => {
    const url = new URL(path, "https://pages.example");
    Object.assign(location, {
      href: url.href,
      pathname: url.pathname,
      search: url.search,
      hash: url.hash,
    });
  };
  const history = Object.fromEntries(
    ["pushState", "replaceState"].map((method) => [
      method,
      (state, _, path) => {
        calls.push({ method, path });
        at(path);
      },
    ]),
  );
  const other = "2b160b47-6df1-4983-81eb-489ca5a26812";
  // Following an inbox row pushes the thread with the Page.
  at("/inbox");
  writePageRoute(id, { history, location, slug: "Plan", thread: "t 1" });
  assert.equal(shownThread(id, location.href), "t 1");
  assert.equal(shownThread(other, location.href), null);
  // Canonicalizing the same Page in place keeps it.
  writePageRoute(id, { history, location, replace: true, slug: "Plan-B" });
  // Another Page, or a push without one, drops it.
  writePageRoute(other, { history, location, replace: true });
  at(`/p/${id}/Plan?thread=t1`);
  writePageRoute(id, { history, location });
  assert.deepEqual(calls, [
    { method: "pushState", path: `/p/${id}/Plan?thread=t%201` },
    { method: "replaceState", path: `/p/${id}/Plan-B?thread=t%201` },
    { method: "replaceState", path: `/p/${other}` },
    { method: "pushState", path: `/p/${id}` },
  ]);
  at(`/p/${id}/Plan?thread=t1#goals`);
  assert.equal(copyLinkPath(id, location, "Plan"), `/p/${id}/Plan`);
  assert.equal(readPageRoute(location.href).path, `/p/${id}`);
});

test("a Page's JSON routes are the Worker's, never a Page the app opens", () => {
  // The gateway answers /p/<id>/meta.json and /card.json; if one ever
  // reaches the app shell, the router shows it as missing, not as the Page.
  for (const file of ["meta.json", "card.json"])
    for (const path of [`/p/${id}/${file}`, `/p/${id}/${file}/`, `/p/${id}/${file}?v=1`])
      assert.equal(readPageRoute(path).kind, "missing", path);
});
test("a Project's JSON and preview routes are the Worker's, never a Project the app opens", () => {
  // The gateway answers /project/<id>/meta.json and /card.json; /s/ is not
  // a Project route and reads as missing too.
  for (const projectId of [`prj_${id}`, `sp_${id}`])
    for (const file of ["meta.json", "card.json", "preview.json", "preview.png"])
      for (const path of [
        `/project/${projectId}/${file}`,
        `/project/${projectId}/${file}/`,
        `/project/${projectId}/${file}?v=1`,
        `/s/${projectId}/${file}`,
      ])
        assert.equal(readPageRoute(path).kind, "missing", path);
});
test("Project slugs, links, threads, and scroll identity match Page route parity", () => {
  const projectId = `prj_${id}`;
  const otherProject = "prj_2b160b47-6df1-4983-81eb-489ca5a26812";
  // The bare address is the Project's listing; its slug stays out of `path`.
  const listing = (slug) => ({
    kind: "project",
    projectId,
    path: `/project/${projectId}`,
    slug,
    document: false,
    library: { ...LIBRARY_DEFAULTS, projectId },
  });
  for (const [path, slug] of [
    [`/project/${projectId}`, null],
    [`/project/${projectId}/`, null],
    [`/project/${projectId}/My-Project`, "My-Project"],
    [`/project/${projectId}/My-Project/`, "My-Project"],
    [`https://pages.example/project/${projectId}/Notes`, "Notes"],
    // An empty thread or fragment names nothing.
    [`/project/${projectId}?thread=`, null],
    [`/project/${projectId}#`, null],
  ])
    assert.deepEqual(readPageRoute(path), listing(slug), path);
  // `doc`, a thread, a view or image, or a heading asks for the document.
  const project = (slug) => ({
    kind: "project",
    projectId,
    path: `/project/${projectId}?doc=1`,
    slug,
    document: true,
  });
  for (const [path, slug] of [
    [`/project/${projectId}?doc=1`, null],
    [`/project/${projectId}/?doc=1`, null],
    [`/project/${projectId}/My-Project?doc=1`, "My-Project"],
    [`/project/${projectId}/My-Project#goals`, "My-Project"],
    [`/project/${projectId}/My-Project?thread=t1`, "My-Project"],
    [`/project/${projectId}?view=sales`, null],
    [`/project/${projectId}?image=${"a".repeat(64)}`, null],
    [`/project/${projectId}?doc=1&sort=title`, null],
  ])
    assert.deepEqual(readPageRoute(path), project(slug), path);
  // A param with no value names nothing to open.
  for (const param of ["thread", "view", "image"])
    assert.equal(readPageRoute(`/project/${projectId}?${param}=`).document, false, param);
  assert.equal(projectDocumentPath(projectId), `/project/${projectId}?doc=1`);
  assert.equal(projectDocumentPath(projectId, "Launch"), `/project/${projectId}/Launch?doc=1`);
  assert.equal(isProjectDocumentRoute(readPageRoute(projectDocumentPath(projectId))), true);
  assert.equal(isProjectDocumentRoute(readPageRoute(`/project/${projectId}`)), false);
  assert.equal(isLibraryRoute(readPageRoute(projectDocumentPath(projectId))), false);
  assert.equal(focusDocumentId(`/project/${projectId}?doc=1`), projectId);
  assert.equal(focusDocumentId(`/project/${projectId}`), null, "a listing opens no document");
  for (const path of [`/s/${projectId}`, `/s/${projectId}/My-Project`, `/s/sp_${id}`])
    assert.equal(readPageRoute(path).kind, "missing", path);
  for (const bad of ["view", "View", "My.Project", "a".repeat(81), "%3Cscript%3E", "a/b"]) {
    assert.equal(readPageRoute(`/project/${projectId}/${bad}`).kind, "missing", bad);
    assert.equal(readPageRoute(`/s/${projectId}/${bad}`).kind, "missing", bad);
  }
  assert.equal(projectPath(projectId, "My-Project"), `/project/${projectId}/My-Project`);
  assert.equal(projectPath(projectId, null), `/project/${projectId}`);
  assert.throws(() => projectPath(projectId, "view"), /Invalid Project slug/);
  assert.equal(
    projectLinkPath({ project_id: projectId, title: "Launch plan" }),
    `/project/${projectId}/Launch-plan`,
  );
  assert.equal(
    projectLinkPath({ project_id: projectId, title: "日本語" }),
    `/project/${projectId}`,
  );
  assert.equal(
    projectUrl("https://pages.example", { project_id: projectId, title: "Launch plan" }),
    `https://pages.example/project/${projectId}/Launch-plan`,
  );
  assert.equal(
    projectUrl("https://pages.example", { project_id: projectId }),
    `https://pages.example/project/${projectId}`,
  );
  assert.equal(
    projectThreadUrl(
      "https://pages.example",
      { project_id: projectId, title: "Launch plan" },
      "t 1",
    ),
    `https://pages.example/project/${projectId}/Launch-plan?thread=t%201`,
  );
  assert.equal(
    sameScrollAddress(`/project/${projectId}`, `/project/${projectId}/Launch-plan`),
    true,
  );
  assert.equal(sameScrollAddress(`/project/${projectId}/Old`, `/project/${projectId}/New`), true);
  assert.equal(sameScrollAddress(`/s/${projectId}/Old`, `/project/${projectId}/New`), false);
  assert.equal(sameScrollAddress(`/project/${projectId}`, `/project/${otherProject}`), false);
  // The document, the listing and each view of the listing scroll apart.
  assert.equal(sameScrollAddress(`/project/${projectId}`, `/project/${projectId}?doc=1`), false);
  assert.equal(
    sameScrollAddress(`/project/${projectId}?doc=1`, `/project/${projectId}/New?thread=t1`),
    true,
  );
  assert.equal(
    sameScrollAddress(`/project/${projectId}`, `/project/${projectId}?sort=title`),
    false,
  );

  const calls = [];
  const location = {};
  const at = (path) => {
    const url = new URL(path, "https://pages.example");
    Object.assign(location, {
      href: url.href,
      pathname: url.pathname,
      search: url.search,
      hash: url.hash,
    });
  };
  const history = Object.fromEntries(
    ["pushState", "replaceState"].map((method) => [
      method,
      (state, _, path) => {
        calls.push({ method, path });
        at(path);
      },
    ]),
  );
  at("/inbox");
  writePageRoute(projectId, { history, location, slug: "Launch", thread: "t 1" });
  assert.equal(shownThread(projectId, location.href), "t 1");
  assert.equal(shownThread(otherProject, location.href), null);
  assert.equal(shownThread(id, location.href), null);
  assert.equal(
    shownThread(projectId, `https://pages.example/s/${projectId}/Legacy?thread=t2#intro`),
    null,
  );
  writePageRoute(projectId, { history, location, replace: true, slug: "Launch-B" });
  at(`/project/${projectId}/Keep/?thread=t2#intro`);
  assert.equal(shownThread(projectId, location.href), "t2");
  writePageRoute(projectId, { history, location, replace: true });
  writePageRoute(otherProject, { history, location, replace: true });
  assert.deepEqual(calls, [
    { method: "pushState", path: `/project/${projectId}/Launch?doc=1&thread=t%201` },
    { method: "replaceState", path: `/project/${projectId}/Launch-B?doc=1&thread=t%201` },
    { method: "replaceState", path: `/project/${projectId}/Keep?doc=1&thread=t2#intro` },
    { method: "replaceState", path: `/project/${otherProject}?doc=1#intro` },
  ]);
  at(`/project/${projectId}/Launch?thread=t1#goals`);
  assert.equal(copyLinkPath(projectId, location.href, "Launch"), `/project/${projectId}/Launch`);
});
test("page and home navigation push history; canonicalization replaces without duplicating", () => {
  const calls = [];
  const location = { pathname: "/", search: "", hash: "" };
  const history = Object.fromEntries(
    ["pushState", "replaceState"].map((method) => [
      method,
      (state, _, path) => {
        calls.push({ method, path });
        const url = new URL(path, "https://pages.invalid");
        Object.assign(location, { pathname: url.pathname, search: url.search, hash: url.hash });
      },
    ]),
  );
  writePageRoute(id, { history, location });
  writePageRoute(id, { history, location });
  writePageRoute(null, { history, location });
  Object.assign(location, { pathname: "/", search: `?page=${id}` });
  writePageRoute(id, { history, location, replace: true });
  assert.deepEqual(calls, [
    { method: "pushState", path: `/p/${id}` },
    { method: "pushState", path: "/" },
    { method: "replaceState", path: `/p/${id}` },
  ]);
});
test("heading fragments: an anchor is written encoded, a replace keeps the visit's fragment", () => {
  const calls = [];
  const location = { pathname: "/", search: "", hash: "" };
  const history = Object.fromEntries(
    ["pushState", "replaceState"].map((method) => [
      method,
      (state, _, path) => {
        calls.push({ method, path });
        const url = new URL(path, "https://pages.invalid");
        Object.assign(location, { pathname: url.pathname, search: url.search, hash: url.hash });
      },
    ]),
  );
  writePageRoute(id, { history, location, anchor: "café-notes" });
  // The same address again writes nothing.
  writePageRoute(id, { history, location, anchor: "café-notes" });
  // Canonicalizing the visit (a legacy link, a Project's document) keeps it.
  Object.assign(location, { pathname: "/", search: `?page=${id}` });
  writePageRoute(id, { history, location, replace: true });
  const project = `prj_${id}`;
  writePageRoute(project, { history, location, replace: true });
  // A new visit and the library start without one.
  writePageRoute(id, { history, location });
  location.hash = "#kept";
  writePageRoute(null, { history, location, replace: true });
  assert.deepEqual(calls, [
    { method: "pushState", path: `/p/${id}#caf%C3%A9-notes` },
    { method: "replaceState", path: `/p/${id}#caf%C3%A9-notes` },
    { method: "replaceState", path: `/project/${project}?doc=1#caf%C3%A9-notes` },
    { method: "pushState", path: `/p/${id}` },
    { method: "replaceState", path: "/" },
  ]);
});
test("/pages and /projects read as the library that covers them", () => {
  for (const path of ["/projects", "/projects/", "/projects?from=home", "/projects?q=a"])
    assert.deepEqual(readPageRoute(path), { kind: "home", library: LIBRARY_DEFAULTS, path: "/" });
  for (const path of ["/pages", "/pages/", "/pages?q=", "/pages?q=%20%20"])
    assert.deepEqual(readPageRoute(path), { kind: "home", library: LIBRARY_DEFAULTS, path: "/" });
  assert.deepEqual(readPageRoute("/pages?q=%20road%20map%20"), {
    kind: "home",
    library: { ...LIBRARY_DEFAULTS, query: "road map" },
    path: "/?q=road+map",
  });
  assert.equal(readPageRoute("/pages?show=shared&sort=title").path, "/?show=shared&sort=title");
  assert.equal(readPageRoute("/pages?show=owned&project=none").path, "/?show=owned&project=none");
  assert.equal(readPageRoute(`/pages?q=${"x".repeat(300)}`).library.query.length, 200);
  for (const path of [
    "/projects/x",
    "/projects//",
    "/pages/x",
    "/pages//",
    "/page",
    "/project",
    "/projectsx",
    "/Pages",
    `/projects/prj_${id}`,
    `/pages/${id}`,
  ])
    assert.equal(readPageRoute(path).kind, "missing", path);
  for (const path of ["/", "/pages?q=a", "/projects", `/p/${id}`, `/project/prj_${id}`, "/missing"])
    assert.equal(isIndexRoute(readPageRoute(path)), false, path);
  assert.equal(libraryPath({ query: "a&b" }), "/?q=a%26b");
  assert.equal(readPageRoute(libraryPath({ query: "a&b=c" })).library.query, "a&b=c");
});
test("/trash is an index route with one address", () => {
  for (const path of ["/trash", "/trash/", "/trash?show=shared", "/trash?q=a#x"])
    assert.deepEqual(readPageRoute(path), { kind: "trash", path: TRASH_PATH }, path);
  assert.equal(TRASH_PATH, "/trash");
  assert.equal(isIndexRoute(readPageRoute("/trash")), true);
  assert.equal(isLibraryRoute(readPageRoute("/trash")), false, "Trash keeps no library view");
  for (const path of ["/trash/x", "/Trash", "/trashed", `/trash/${id}`])
    assert.equal(readPageRoute(path).kind, "missing", path);
});
test("a Project's listing is at the Project's address, and `project=<id>` reads as it", () => {
  const projectId = `prj_${id}`;
  for (const address of [
    `/project/${projectId}`,
    `/project/${projectId}?show=owned`,
    `/project/${projectId}?show=shared`,
    `/project/${projectId}?project=none`,
    `/?project=${projectId}`,
    `/?show=owned&project=${projectId}`,
    `/pages?project=${projectId}`,
    `/pages?show=owned&project=${projectId}`,
  ]) {
    const route = readPageRoute(address);
    assert.equal(route.kind, "project", address);
    assert.equal(route.document, false, address);
    assert.equal(isLibraryRoute(route), true, address);
    assert.equal(route.library.projectId, projectId);
    assert.equal(route.library.access, null, "a member's Pages there are shared, not owned");
    assert.equal(route.path, `/project/${projectId}`, address);
  }
  // The rest of the view rides in the Project address's search.
  const searched = readPageRoute(`/?q=road&sort=title&project=${projectId}`);
  assert.equal(searched.path, `/project/${projectId}?q=road&sort=title`);
  assert.deepEqual(readPageRoute(searched.path).library, searched.library);
  assert.equal(
    libraryPath({ projectId, sort: "title" }, "Launch"),
    `/project/${projectId}/Launch?sort=title`,
  );
  const loose = readPageRoute("/?project=none");
  assert.equal(loose.kind, "home", "the Pages in no Project stay at /");
  assert.equal(loose.path, "/?show=owned&project=none");
  assert.equal(loose.library.access, "owned", "loose Pages are owned");
});
test("/inbox is an index route whose view lives in the address, waiting by default", () => {
  for (const path of ["/inbox", "/inbox/", "/inbox?view=waiting", "/inbox?view=nonsense"])
    assert.deepEqual(readPageRoute(path), { kind: "inbox", inbox: "waiting", path: INBOX_PATH });
  for (const view of ["unread", "open", "resolved"])
    assert.deepEqual(readPageRoute(`/inbox?view=${view}`), {
      kind: "inbox",
      inbox: view,
      path: `/inbox?view=${view}`,
    });
  assert.equal(isIndexRoute(readPageRoute("/inbox?view=open")), true);
  for (const path of ["/inbox/x", "/inboxes", "/Inbox"])
    assert.equal(readPageRoute(path).kind, "missing", path);
  assert.deepEqual(INBOX_VIEWS, ["waiting", "unread", "open", "resolved"]);
  assert.equal(inboxPath(), "/inbox");
  assert.equal(inboxPath("resolved"), "/inbox?view=resolved");
  assert.equal(inboxPath("agents"), "/inbox", "a view the screen doesn't show is the default");
  assert.equal(inboxPath("unread"), "/inbox?view=unread", "every unread thread");
  assert.equal(normalizeInboxView(null), "waiting");
});
test("a library query has one rule for the box, the request and the address", () => {
  assert.equal(PAGES_QUERY_MAX, 200);
  assert.equal(normalizePagesQuery(undefined), "");
  assert.equal(normalizePagesQuery(null), "");
  assert.equal(normalizePagesQuery("  road  "), "road");
  assert.equal(normalizePagesQuery("x".repeat(250)), "x".repeat(200));
  // A cut that would end inside a word with spaces before it drops the spaces.
  assert.equal(normalizePagesQuery("x".repeat(199) + " yz"), "x".repeat(199));
  // A cut never leaves half a surrogate pair, which list_pages would count
  // and the address would mangle.
  const emoji = "x".repeat(199) + "😀";
  assert.equal(normalizePagesQuery(emoji), "x".repeat(199));
  for (const raw of ["  road map ", "x".repeat(300), emoji, "a&b=c"]) {
    const query = normalizePagesQuery(raw);
    assert.ok(query.length <= PAGES_QUERY_MAX);
    assert.equal(normalizePagesQuery(query), query, "normalizing twice changes nothing");
    assert.equal(
      readPageRoute(libraryPath({ query: raw })).library.query,
      query,
      "a reload lists the same search",
    );
    assert.equal(libraryPath({ query }), libraryPath({ query: raw }));
  }
});
test("the search box clamps by code point, so it holds exactly what a search sends", () => {
  const ascii = "x".repeat(199);
  // 199 ASCII units and one emoji is 201 units: the emoji doesn't fit.
  assert.equal(clampPagesQuery(ascii + "😀"), ascii);
  assert.equal(clampPagesQuery(ascii + "😀 more"), ascii);
  // A maxLength-style cut that already split the pair loses the stray half.
  assert.equal(clampPagesQuery(ascii + "\uD83D"), ascii);
  // An emoji that fits stays whole; spaces are the caller's to trim.
  assert.equal(clampPagesQuery("x".repeat(198) + "😀"), "x".repeat(198) + "😀");
  assert.equal(clampPagesQuery("  road  "), "  road  ");
  assert.equal(clampPagesQuery(undefined), "");
  for (const raw of [ascii + "😀", ascii + "\uD83D", "x".repeat(198) + "😀", " " + ascii + "😀"]) {
    const stored = clampPagesQuery(raw);
    const query = normalizePagesQuery(stored);
    assert.equal(normalizePagesQuery(raw), query, "the box and a direct request agree");
    assert.equal(
      readPageRoute(libraryPath({ query: stored })).library.query,
      query,
      "and so does the address",
    );
    assert.equal(query.isWellFormed(), true);
  }
});
test("index routes push once and search edits replace the entry", () => {
  const calls = [];
  const location = { pathname: "/", search: "", hash: "" };
  const history = Object.fromEntries(
    ["pushState", "replaceState"].map((method) => [
      method,
      (state, _, path) => {
        calls.push({ method, path, state });
        const url = new URL(path, "https://pages.invalid");
        Object.assign(location, { pathname: url.pathname, search: url.search, hash: url.hash });
      },
    ]),
  );
  writeRoute("/inbox", { history, location });
  writeRoute("/inbox", { history, location });
  writeRoute(libraryPath({ query: "road" }), { history, location, replace: true });
  writeRoute(TRASH_PATH, { history, location, state: { index: "trash" } });
  assert.deepEqual(calls, [
    { method: "pushState", path: "/inbox", state: null },
    { method: "replaceState", path: "/?q=road", state: null },
    { method: "pushState", path: "/trash", state: { index: "trash" } },
  ]);
});
test("a push records the scroll position in the entry it leaves; a replace keeps it", () => {
  const location = { pathname: "/", search: "", hash: "" };
  const entries = [{ state: null, path: "/" }];
  let index = 0;
  const history = {
    get state() {
      return entries[index].state;
    },
    pushState(state, _, path) {
      entries.splice(index + 1, Infinity, { state, path });
      index++;
      const url = new URL(path, "https://pages.invalid");
      Object.assign(location, { pathname: url.pathname, search: url.search, hash: url.hash });
    },
    replaceState(state, _, path) {
      entries[index] = { state, path: path ?? entries[index].path };
      if (path === undefined) return;
      const url = new URL(path, "https://pages.invalid");
      Object.assign(location, { pathname: url.pathname, search: url.search, hash: url.hash });
    },
  };
  const at = (y) => ({ history, location, scrollY: y });
  writePageRoute(id, at(120));
  assert.deepEqual(entries[0].state, { [SCROLL_STATE_KEY]: { path: "/", y: 120 } });
  assert.deepEqual(entries[1].state, { pageId: id });
  rememberScroll(480, { history, location });
  assert.equal(savedScroll({ history, location }), 480);
  // A heading link on the same Page: a new entry, without the old position.
  writeRoute(`/p/${id}#plan`, { ...at(500), state: history.state });
  assert.deepEqual(entries[1].state, {
    pageId: id,
    [SCROLL_STATE_KEY]: { path: `/p/${id}`, y: 500 },
  });
  assert.deepEqual(entries[2].state, { pageId: id });
  assert.equal(savedScroll({ history, location }), null);
  // Canonicalizing the same address keeps the entry's position; moving it
  // elsewhere drops it.
  rememberScroll(64, { history, location });
  writePageRoute(id, { ...at(64), replace: true, anchor: "notes" });
  assert.deepEqual(entries[2].state, {
    pageId: id,
    [SCROLL_STATE_KEY]: { path: `/p/${id}`, y: 64 },
  });
  writePageRoute(`prj_${id}`, { ...at(64), replace: true });
  assert.deepEqual(entries[2].state, { pageId: `prj_${id}` });
  // A position measured at another address isn't this entry's.
  entries[2].state = { [SCROLL_STATE_KEY]: { path: "/inbox", y: 10 } };
  assert.equal(savedScroll({ history, location }), null);
  // No scroll position to read (outside a browser): nothing is recorded.
  rememberScroll(undefined, { history, location });
  assert.deepEqual(entries[2].state, { [SCROLL_STATE_KEY]: { path: "/inbox", y: 10 } });
});
test("a Page's scroll position survives its slug arriving or changing in the address", () => {
  const location = {
    pathname: `/p/${id}`,
    search: "",
    hash: "#plan",
    get href() {
      return `https://pages.example${this.pathname}${this.search}${this.hash}`;
    },
  };
  const entries = [{ state: { pageId: id }, path: `/p/${id}#plan` }];
  const history = {
    get state() {
      return entries[0].state;
    },
    replaceState(state, _, path) {
      entries[0] = { state, path: path ?? entries[0].path };
      if (path === undefined) return;
      const url = new URL(path, "https://pages.invalid");
      Object.assign(location, { pathname: url.pathname, search: url.search, hash: url.hash });
    },
  };
  rememberScroll(640, { history, location });
  // The title's slug arrives in place, the way address-slug.ts writes it.
  history.replaceState(history.state, "", `/p/${id}/Quarterly-plan#plan`);
  assert.equal(savedScroll({ history, location }), 640);
  // A rename changes it; a reload or Back to this entry still restores.
  history.replaceState(history.state, "", `/p/${id}/Annual-plan#plan`);
  assert.equal(savedScroll({ history, location }), 640);
  // Measuring again at the slugged address records it there, once.
  rememberScroll(700, { history, location });
  assert.deepEqual(entries[0].state[SCROLL_STATE_KEY], { path: `/p/${id}/Annual-plan`, y: 700 });
  // A replace that canonicalizes the same Page keeps the position.
  writePageRoute(id, { history, location, replace: true, scrollY: 700 });
  assert.equal(location.pathname, `/p/${id}/Annual-plan`);
  writeRoute(`/p/${id}#notes`, { history, location, replace: true, state: { pageId: id } });
  assert.equal(savedScroll({ history, location }), 700);
  // Another Page's position never counts here.
  const other = "2b160b47-6df1-4983-81eb-489ca5a26812";
  assert.equal(sameScrollAddress(`/p/${other}/Annual-plan`, `/p/${id}/Annual-plan`), false);
  assert.equal(sameScrollAddress(`/p/${id}`, `/p/${id}/Annual-plan`), true);
  assert.equal(sameScrollAddress("/?q=a", "/?q=a"), true);
  assert.equal(sameScrollAddress("/?q=a", "/"), false);
  assert.equal(sameScrollAddress(undefined, `/p/${id}`), false);
});
test("modified clicks preserve open-in-new-tab behavior", () => {
  assert.equal(isPlainNavigation({ button: 0 }), true);
  for (const extra of [
    { button: 1 },
    { ctrlKey: true },
    { metaKey: true },
    { shiftKey: true },
    { altKey: true },
    { defaultPrevented: true },
  ])
    assert.equal(isPlainNavigation({ button: 0, ...extra }), false);
});
test("local pending pages survive catalog refresh without resurrecting removed remote pages", () => {
  const remote = [{ page_id: "one", title: "Remote" }],
    local = [
      { page_id: "one", title: "Old" },
      { page_id: "pending", pending: true },
      { page_id: "deleted", pending: false },
    ];
  assert.deepEqual(mergePageListings(remote, local), [remote[0], local[1]]);
  assert.deepEqual(mergePageListings(null, local), local);
  // A pending copy of someone else's Page lists only where the server does.
  const shared = { page_id: "shared", pending: true, registered: true, owned: false };
  assert.deepEqual(mergePageListings(remote, [...local, shared]), [remote[0], local[1]]);
  assert.deepEqual(mergePageListings([...remote, { page_id: "shared" }], [shared]), [
    remote[0],
    { page_id: "shared" },
  ]);
  assert.deepEqual(mergePageListings(null, [shared]), [shared]);
});
const prj = "prj_2b160b47-6df1-4983-81eb-489ca5a26812";
test("the library keeps its view in the address, defaults left out", () => {
  const view = {
    query: " road ",
    access: "owned",
    sort: "title",
    group: "project",
    projectId: prj,
  };
  const path = libraryPath(view);
  assert.equal(path, `/project/${prj}?q=road&sort=title&group=project`);
  const route = readPageRoute(path);
  assert.deepEqual(route.library, { ...view, access: null, query: "road" });
  assert.equal(route.path, path, "a route's path is its canonical address");
  assert.equal(isLibraryRoute(route), true);
  const home = readPageRoute(libraryPath({ ...view, projectId: null }));
  assert.equal(home.kind, "home");
  assert.equal(home.path, "/?q=road&show=owned&sort=title&group=project");
  assert.equal(isLibraryRoute(home), true);
  assert.equal(libraryPath(), "/");
  assert.equal(libraryPath(LIBRARY_DEFAULTS), "/");
  assert.equal(libraryPath({ projectId: prj }), `/project/${prj}`);
  assert.equal(libraryPath({ projectId: NO_PROJECT }), "/?show=owned&project=none");
  assert.equal(libraryPath({ access: "shared" }), "/?show=shared");
  assert.equal(libraryPath({ group: "date" }), "/");
  assert.equal(libraryPath({ group: null }), "/?group=none");
  assert.equal(libraryPath({ group: "none" }), "/?group=none");
  assert.equal(libraryPath({ group: "project" }), "/?group=project");
  assert.equal(libraryPath({ sort: "title" }), "/?sort=title");
  assert.equal(libraryPath({ sort: "title", group: null }), "/?sort=title");
  assert.equal(libraryPath({ sort: "title", group: "project" }), "/?sort=title&group=project");
  assert.equal(isIndexRoute(readPageRoute("/?show=shared")), false, "Home starts the editor");
  assert.equal(isLibraryRoute(readPageRoute("/projects")), true);
  assert.equal(readPageRoute(`/?page=${id}&show=shared`).kind, "page", "legacy links still open");
});

test("one rule normalizes the library view: unknown values, Projects and date groups", () => {
  assert.equal(LIBRARY_DEFAULTS.group, "date");
  assert.equal(defaultLibraryGroup("activity"), "date");
  assert.equal(defaultLibraryGroup("title"), null);
  assert.deepEqual(normalizeLibraryView(), LIBRARY_DEFAULTS);
  assert.deepEqual(normalizeLibraryView(null), LIBRARY_DEFAULTS);
  assert.deepEqual(
    normalizeLibraryView({ access: "everyone", sort: "created", group: "author", projectId: "x" }),
    LIBRARY_DEFAULTS,
    "values this build doesn't know fall back to the defaults",
  );
  assert.deepEqual(normalizeLibraryView({ projectId: prj }), {
    ...LIBRARY_DEFAULTS,
    projectId: prj,
  });
  assert.deepEqual(normalizeLibraryView({ access: "owned", projectId: prj }), {
    ...LIBRARY_DEFAULTS,
    projectId: prj,
  });
  assert.deepEqual(normalizeLibraryView({ projectId: NO_PROJECT }), {
    ...LIBRARY_DEFAULTS,
    access: "owned",
    projectId: NO_PROJECT,
  });
  assert.deepEqual(
    normalizeLibraryView({ access: "shared", projectId: prj }),
    { ...LIBRARY_DEFAULTS, access: "shared" },
    "list_pages refuses shared with project_id, so the shared tab drops the Project",
  );
  assert.equal(normalizeLibraryView({ group: null }).group, null);
  assert.equal(normalizeLibraryView({ group: "none" }).group, null);
  assert.equal(normalizeLibraryView({ sort: "title" }).group, null);
  assert.equal(normalizeLibraryView({ sort: "title", group: "date" }).group, null);
  assert.equal(normalizeLibraryView({ sort: "title", group: "none" }).group, null);
  assert.equal(normalizeLibraryView({ sort: "title", group: "project" }).group, "project");
  assert.equal(normalizeLibraryView({ group: "date" }).group, "date");
  assert.equal(groupApplies("date", "activity"), true);
  assert.equal(groupApplies("date", "title"), false);
  assert.equal(groupApplies(null, "title"), true);
  assert.deepEqual(
    LIBRARY_SORTS.map((entry) => entry.value),
    ["activity", "title"],
  );
  assert.equal(
    readPageRoute("/?show=shared&project=" + prj).path,
    "/?show=shared",
    "an address list_pages would refuse is rewritten",
  );
  for (const [input, expectedPath, expectedGroup, expectedSort = "activity"] of [
    ["/", "/", "date"],
    ["/?group=date", "/", "date"],
    ["/?group=none", "/?group=none", null],
    ["/?group=project", "/?group=project", "project"],
    ["/?sort=title", "/?sort=title", null, "title"],
    ["/?sort=title&group=none", "/?sort=title", null, "title"],
    ["/?sort=title&group=project", "/?sort=title&group=project", "project", "title"],
    ["/pages?sort=title&group=date", "/?sort=title", null, "title"],
  ]) {
    const route = readPageRoute(input);
    assert.equal(route.path, expectedPath, input);
    assert.equal(route.library.group, expectedGroup, input);
    assert.equal(route.library.sort, expectedSort, input);
  }
  for (const view of [
    {},
    { group: null },
    { group: "none" },
    { group: "project" },
    { sort: "title" },
    { sort: "title", group: null },
    { query: "x".repeat(300), access: "shared", group: "date" },
    { projectId: prj, sort: "title", group: "project" },
  ]) {
    const once = normalizeLibraryView(view);
    assert.deepEqual(normalizeLibraryView(once), once, "normalizing twice changes nothing");
    assert.deepEqual(readPageRoute(libraryPath(once)).library, once, "a reload agrees");
  }
});

test("a library request is the view without its grouping", () => {
  const request = libraryRequest({ query: "a", group: "date", projectId: prj });
  assert.deepEqual(request, { query: "a", access: null, sort: "activity", projectId: prj });
  assert.equal(sameLibraryRequest(request, { ...request }), true);
  assert.equal(sameLibraryRequest(request, libraryRequest({ query: "a", projectId: prj })), true);
  for (const change of [
    { query: "b" },
    { access: "owned" },
    { sort: "title" },
    { projectId: null },
  ])
    assert.equal(sameLibraryRequest(request, { ...request, ...change }), false);
  assert.equal(sameLibraryRequest(undefined, request), false);
});

test("a push records the position from the named scroll source, not the window", (t) => {
  const location = { pathname: "/p/a", search: "", hash: "" };
  const states = [null];
  const history = {
    get state() {
      return states.at(-1);
    },
    pushState: (state) => states.push(state),
    replaceState: (state) => (states[states.length - 1] = state),
  };
  // A phone's Page scrolls in its own box while the window stays at 0.
  readScrollFrom(() => 2000);
  t.after(() => readScrollFrom(() => globalThis.scrollY));
  writeRoute("/p/b", { history, location });
  assert.deepEqual(states[0], { [SCROLL_STATE_KEY]: { path: "/p/a", y: 2000 } });
});
