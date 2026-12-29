// Independent owner sessions and a Project viewer on a disposable local OIDC host.
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { expect } from "@playwright/test";
import { api, keepListView, launchSmokeBrowser, smokeEnv, tool } from "./smoke-harness.ts";
import { projectListingAddress } from "./page-address.mjs";

const { origin, output } = await smokeEnv();
const browser = await launchSmokeBrowser();
async function signIn(width, email = "dev@localhost") {
  const context = await browser.newContext({ viewport: { width, height: 900 } });
  await context.addInitScript(keepListView);
  const page = await context.newPage();
  const login = await context.request.get(origin + "/api/auth/login", { maxRedirects: 0 });
  const issuer = new URL(login.headers().location);
  issuer.searchParams.set("login_hint", email);
  await page.goto(issuer.href);
  await expect(page.locator(".account-actions")).toBeVisible();
  return page;
}
try {
  const reader = await signIn(1280);
  const writer = await signIn(390);
  const mutate = async (operation, args) => {
    const result = await tool(writer, operation, { ...args, nonce: crypto.randomUUID() });
    assert.equal(result.status, 200, JSON.stringify(result.body));
    return result.body;
  };
  // Headless Chromium keeps both contexts visible. Drive the browser lifecycle
  // explicitly so the away/return sequence is deterministic.
  let reads = 0;
  reader.on("request", (request) => {
    if (
      request.url() === origin + "/api/tools" &&
      request.method() === "POST" &&
      ["list_pages", "list_projects"].includes(request.postDataJSON()?.operation)
    )
      reads++;
  });
  const away = (tab = reader) =>
    tab.evaluate(() => {
      Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
      document.dispatchEvent(new Event("visibilitychange"));
      window.dispatchEvent(new Event("blur"));
    });
  const resume = (tab = reader) =>
    tab.evaluate(() => {
      delete document.visibilityState;
      document.dispatchEvent(new Event("visibilitychange"));
      window.dispatchEvent(new Event("focus"));
    });
  const project = await mutate("create_project", { title: "Return fixture" });
  await reader.goto(origin + "/");
  // A Project on Home is one link whose name starts with the title.
  const cover = (tab, title) =>
    tab.locator("main.library-home a[href^='/project/']").filter({ hasText: title });
  await expect(cover(reader, "Return fixture")).toBeVisible();
  await away();
  await mutate("create_project", { title: "Created while away" });
  const newProject = cover(reader, "Created while away");
  await expect(newProject).toHaveCount(0);
  await resume();
  await expect(newProject).toBeVisible();
  await reader.goto(origin + "/project/" + project.project_id);
  const createPage = (title) =>
    mutate("create_page", { title, project_id: project.project_id, markdown: title });
  // Before the listing mounts the progress bar is also absent. Only the
  // confirmed empty state proves the first read finished before we left.
  await expect(reader.locator(".library-empty")).toHaveText("No Pages in this Project.");
  await away();
  const first = await createPage("Library return");
  const added = reader.getByRole("link", { name: /Library return/ }).first();
  await expect(added).toHaveCount(0);
  await resume();
  await expect(added).toBeVisible();
  await expect(reader).toHaveURL(projectListingAddress(origin, project.project_id));
  await reader.setViewportSize({ width: 390, height: 844 });
  // The Project's document, with its tree, is its address with ?doc=1.
  await reader.goto(project.url + "?doc=1");
  const tree = reader.getByRole("navigation", { name: "Pages in Return fixture" });
  await tree.getByRole("button", { name: /\d+ Pages?/ }).click();
  await expect(tree.getByRole("link", { name: "Library return" })).toBeVisible();
  await away();
  const before = reads;
  const created = await createPage("Tree return");
  const child = tree.getByRole("link", { name: "Tree return" });
  await expect(child).toHaveCount(0);
  assert.equal(reads, before, "no listing read while hidden");
  await resume();
  await expect(child).toBeVisible();
  assert.equal(reads, before + 1, "visibility and focus share one tree read");
  await away();
  await mutate("move_page", { page_id: created.page_id, project_id: null });
  await expect(child).toBeVisible();
  await resume();
  await expect(child).toHaveCount(0);
  await expect(tree.getByRole("link", { name: "Library return" })).toBeVisible();
  const revision = async (id) => {
    const read = await tool(writer, "read_page", { page_id: id, include_content: false });
    assert.equal(read.status, 200);
    return read.body.revision;
  };
  await away();
  await mutate("edit_page", {
    page_id: first.page_id,
    revision: await revision(first.page_id),
    operations: [{ op: "set_title", title: "Renamed while away" }],
  });
  await resume();
  const renamed = tree.getByRole("link", { name: "Renamed while away" });
  await expect(renamed).toBeVisible();

  const member = await signIn(390, "alice@localhost");
  const identity = await api(member, "/api/auth/session");
  const grant = {
    action: "set_role",
    project_id: project.project_id,
    principal: identity.body.identity.principal,
  };
  const access = await mutate("manage_project_access", {
    ...grant,
    expected_revision: 0,
    role: "viewer",
  });
  await member.goto(origin + "/");
  const shared = cover(member, "Return fixture");
  await expect(shared).toBeVisible();
  await away(member);
  await mutate("manage_project_access", {
    ...grant,
    expected_revision: access.revision,
    role: null,
  });
  await resume(member);
  await expect(shared).toHaveCount(0);

  await away();
  await mutate("delete_page", { page_id: first.page_id, revision: await revision(first.page_id) });
  await resume();
  await expect(renamed).toHaveCount(0);
} finally {
  await browser.close();
}
await writeFile(output + "/report.json", JSON.stringify({ cleaned: true }));
