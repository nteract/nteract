// Trash, restore, and permanent deletion across two local OIDC accounts.
// The owner uses the browser Trash UI; the collaborator observes access changes.
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { expect } from "@playwright/test";
import {
  api,
  createMcpClient,
  createStepLogger,
  launchSmokeBrowser,
  signIn as signInLocal,
  smokeEnv,
  tool,
} from "./smoke-harness.ts";

const { origin, output, keys } = await smokeEnv({ defaultOutput: "/tmp/pages-trash-browser" });
const browser = await launchSmokeBrowser();
const report = { completed: [], errors: [] };
const complete = createStepLogger("Trash E2E", report);
let pageId, owner, editor, fresh;
const mcp = createMcpClient({ origin, keys, driver: "Trash E2E agent" });
const content = (page) => page.locator("wg-content");
const signIn = (email) =>
  signInLocal(browser, origin, email, {
    acceptDialogs: true,
    onError: (error) => report.errors.push(error.message),
  });
/** Trash by Home's link when `page` is on Home, else by its address. */
async function openTrash(page) {
  if (new URL(page.url()).pathname === "/")
    await page
      .getByRole("navigation", { name: "Lists" })
      .getByRole("link", { name: "Trash", exact: true })
      .click();
  else await page.goto(origin + "/trash");
  await expect(page).toHaveURL(origin + "/trash");
  await expect(page.locator(".trash-view")).toBeVisible();
}
const listed = async (page, args = {}) =>
  (await tool(page, "list_pages", args)).body.pages.some((entry) => entry.page_id === pageId);
try {
  owner = await signIn("dev@localhost");
  editor = await signIn("alice@localhost");
  const title = "Trash fixture " + Date.now();
  const created = await tool(owner, "create_page", {
    title,
    markdown: "Trash keeps this sentence.",
    nonce: crypto.randomUUID(),
  });
  assert.equal(created.status, 200);
  pageId = created.body.page_id;
  report.pageId = pageId;
  const read = (await tool(owner, "read_page", { page_id: pageId })).body;
  const commented = await tool(owner, "manage_page_comment", {
    page_id: pageId,
    revision: read.revision,
    nonce: crypto.randomUUID(),
    action: "add",
    node_id: read.outline.entries[0].node_id,
    body: "Keep this comment",
  });
  assert.equal(commented.status, 200);
  const current = await api(owner, `/api/access?page=${pageId}`);
  const invite = await api(owner, `/api/access?page=${pageId}`, {
    action: "invite",
    email: "alice@localhost",
    role: "editor",
    expected_revision: current.body.access.revision,
    nonce: crypto.randomUUID(),
  });
  assert.equal(invite.status, 200);
  await editor.goto(`${origin}/p/${pageId}`);
  await expect(content(editor)).toContainText("Trash keeps this sentence.");
  await expect(content(editor)).toHaveAttribute("contenteditable", "true");
  assert.equal(await listed(editor), true);
  complete("Owner created, commented, and shared a Page with an editor");

  await owner.goto(`${origin}/p/${pageId}`);
  await expect(content(owner)).toContainText("Trash keeps this sentence.");
  await owner.getByLabel("Document actions", { exact: true }).click();
  await owner.getByRole("button", { name: "Move to Trash" }).click();
  await expect(owner.getByText("Moved to Trash")).toBeVisible();
  assert.equal(await listed(owner), false);
  assert.equal(await listed(owner, { in_trash: true }), true);
  await expect(editor.getByText(/in its owner's Trash/).first()).toBeVisible({ timeout: 30000 });
  await expect(content(editor)).not.toHaveAttribute("contenteditable", "true");
  const editorConnect = await api(editor, `/api/connect?page=${pageId}`);
  assert.equal(editorConnect.status, 403);
  assert.equal(editorConnect.body.code, "page_trashed");
  assert.equal(await listed(editor), false);
  await editor.screenshot({ path: `${output}/trash-collaborator.png` });
  complete("Move to Trash hid the Page and closed the editor's access with page_trashed");

  if (keys) {
    const ownerRead = await mcp("owner", "read_page", { page_id: pageId, comments: "none" });
    assert.equal(ownerRead.isError, false);
    assert.equal(ownerRead.body.trash.state, "trashed");
    const edit = await mcp("owner", "edit_page", {
      page_id: pageId,
      revision: ownerRead.body.revision,
      nonce: crypto.randomUUID(),
      operations: [
        {
          op: "replace_match",
          node_id: read.outline.entries[0].node_id,
          match_text: "keeps",
          replacement: "lost",
        },
      ],
    });
    assert.equal(edit.isError, true);
    assert.equal(edit.body.code, "page_trashed");
    assert.equal((await mcp("editor", "read_page", { page_id: pageId })).isError, true);
    const trash = await mcp("owner", "list_pages", { in_trash: true });
    assert.ok(trash.body.pages.some((entry) => entry.page_id === pageId));
    complete("MCP owner reads trashed Page read-only; editor read denied; in_trash lists it");
  }

  await openTrash(owner);
  await expect(owner.getByText(/hidden from collaborators/i)).toHaveCount(0);
  const row = owner.locator(".trash-row").filter({ hasText: title });
  await expect(row).toBeVisible();
  await expect(owner.getByRole("button", { name: "Empty Trash" })).toBeVisible();
  await owner.screenshot({ path: `${output}/trash-view.png` });
  await row.getByRole("link", { name: new RegExp(title) }).click();
  // This tab still has the writer replica it used before trashing. The
  // preview reloads onto a reader replica; a possible draft asks first.
  const preview = owner.getByText("This Page is in Trash.");
  const reload = owner.getByRole("button", { name: "Reload current Page" });
  await expect(preview.or(reload)).toBeVisible({ timeout: 30000 });
  // The prompt disappears on its own once the preview takes over, so a click
  // can race its removal; the preview is what this step needs.
  if (await reload.isVisible())
    await reload.click({ timeout: 5000 }).catch(async (error) => {
      if (!(await preview.isVisible())) throw error;
    });
  await expect(preview).toBeVisible({ timeout: 30000 });
  await expect(content(owner)).toContainText("Trash keeps this sentence.");
  await expect(content(owner)).not.toHaveAttribute("contenteditable", "true");
  await expect(owner.getByLabel("Page title")).toHaveAttribute("readonly", "");
  await owner.screenshot({ path: `${output}/trash-owner-preview.png` });
  complete("Owner opened a read-only preview from Trash");

  // A browser that never opened the Page before previews on a fresh reader
  // key. Restore must move it to a writer replica whose edits sync.
  fresh = await signIn("dev@localhost");
  await openTrash(fresh);
  await fresh
    .locator(".trash-row")
    .filter({ hasText: title })
    .getByRole("link", { name: new RegExp(title) })
    .click();
  await expect(fresh.getByText("This Page is in Trash.")).toBeVisible({ timeout: 30000 });
  await expect(content(fresh)).not.toHaveAttribute("contenteditable", "true");
  await fresh.getByRole("button", { name: "Restore", exact: true }).click();
  await expect(content(fresh)).toHaveAttribute("contenteditable", "true", { timeout: 30000 });
  await content(fresh).focus();
  await fresh.keyboard.press("ControlOrMeta+End");
  await fresh.keyboard.type(" Edited after restore.");
  await expect(fresh.getByRole("status").filter({ hasText: /^Saved$/ })).toBeVisible({
    timeout: 30000,
  });
  await expect
    .poll(async () => (await tool(owner, "read_page", { page_id: pageId })).body.blocks[0].markdown)
    .toContain("Edited after restore.");
  await fresh.screenshot({ path: `${output}/trash-restored-fresh.png` });
  complete("A fresh browser previewed from Trash, restored, edited, and reached Saved");

  await owner.goto(`${origin}/p/${pageId}`);
  await expect(content(owner)).toHaveAttribute("contenteditable", "true", { timeout: 30000 });
  assert.equal(await listed(owner), true);
  assert.equal(await listed(owner, { in_trash: true }), false);
  const restored = (await tool(owner, "read_page", { page_id: pageId, comments: "all" })).body;
  assert.equal(restored.title, title);
  assert.equal(restored.comments.length, 1);
  await editor.goto(`${origin}/p/${pageId}`);
  await expect(content(editor)).toContainText("Trash keeps this sentence.");
  await expect(content(editor)).toHaveAttribute("contenteditable", "true", { timeout: 30000 });
  assert.equal((await api(editor, `/api/connect?page=${pageId}`)).body.access.role, "editor");
  assert.equal(await listed(editor), true);
  complete("Restore returned content, comments, and the editor's role and listing");

  const again = (await tool(owner, "read_page", { page_id: pageId })).body;
  await tool(owner, "list_pages");
  const trashedAgain = await tool(owner, "delete_page", {
    page_id: pageId,
    revision: again.revision,
    nonce: crypto.randomUUID(),
  });
  assert.equal(trashedAgain.status, 200);
  await owner.goto(origin + "/");
  await openTrash(owner);
  await row.getByRole("button", { name: "Delete permanently" }).click();
  const review = owner.locator(".purge-confirmation");
  await expect(review).toContainText("1 comment will be deleted.");
  await expect(review).toContainText("1 collaborator will lose access");
  await owner.screenshot({ path: `${output}/trash-purge-review.png` });
  await review.getByRole("button", { name: "Delete permanently", exact: true }).click();
  await expect(owner.getByText("Page deleted permanently")).toBeVisible();
  await expect(owner.getByText("Trash is empty.")).toBeVisible();
  const art = owner.locator('img[src="/empty-trash.webp"]');
  for (const width of [390, 1280]) {
    await owner.setViewportSize({ width, height: 820 });
    await expect(art).toBeInViewport();
    assert.ok(
      await art.evaluate(async (img) => {
        await img.decode();
        return img.naturalWidth > 0 && img.getBoundingClientRect().right <= innerWidth;
      }),
    );
    await owner.screenshot({ path: `${output}/trash-empty-${width}.png` });
  }
  assert.equal((await tool(owner, "read_page", { page_id: pageId })).status, 404);
  assert.equal(await listed(owner, { in_trash: true }), false);

  // Create and trash 2 more Pages to exercise Empty Trash in light/dark at 1280px and 390px.
  const bulkIds = [];
  for (const label of ["Bulk Trash One", "Bulk Trash Two"]) {
    const made = await tool(owner, "create_page", {
      title: `${label} ${Date.now()}`,
      markdown: `Body for ${label}.`,
      nonce: crypto.randomUUID(),
    });
    assert.equal(made.status, 200);
    const id = made.body.page_id;
    bulkIds.push(id);
    const readBulk = (await tool(owner, "read_page", { page_id: id })).body;
    const trashedBulk = await tool(owner, "delete_page", {
      page_id: id,
      revision: readBulk.revision,
      nonce: crypto.randomUUID(),
    });
    assert.equal(trashedBulk.status, 200);
  }
  await owner.goto(origin + "/");
  await openTrash(owner);
  const emptyTrashBtn = owner.getByRole("button", { name: "Empty Trash" });
  await expect(emptyTrashBtn).toBeVisible();
  await expect(owner.getByText(/hidden from collaborators/i)).toHaveCount(0);

  for (const scheme of ["light", "dark"]) {
    await owner.emulateMedia({ colorScheme: scheme });
    await expect(owner.locator("html")).toHaveClass(scheme === "dark" ? /dark/ : /light/);
    for (const width of [1280, 390]) {
      await owner.setViewportSize({ width, height: 820 });
      await expect(emptyTrashBtn).toBeVisible();
      await owner.screenshot({
        path: `${output}/trash-populated-${width}-${scheme}.png`,
        animations: "disabled",
      });
    }
  }

  await owner.setViewportSize({ width: 1280, height: 820 });
  for (const scheme of ["light", "dark"]) {
    await owner.emulateMedia({ colorScheme: scheme });
    await expect(owner.locator("html")).toHaveClass(scheme === "dark" ? /dark/ : /light/);
    await emptyTrashBtn.click();
    const emptyDialog = owner.locator('.empty-trash-confirmation[role="alertdialog"]');
    await expect(emptyDialog).toBeVisible();
    await expect(emptyDialog).toContainText("Permanently delete all 2 Pages in Trash?");
    await owner.screenshot({
      path: `${output}/trash-empty-dialog-${scheme}.png`,
      animations: "disabled",
    });
    if (scheme === "light") {
      await emptyDialog.getByRole("button", { name: "Cancel", exact: true }).click();
      await expect(emptyDialog).toHaveCount(0);
    } else {
      await emptyDialog.getByRole("button", { name: "Empty Trash", exact: true }).click();
    }
  }

  await expect(owner.getByText("Trash emptied")).toBeVisible({ timeout: 30000 });
  await expect(owner.getByText("Trash is empty.")).toBeVisible();
  await expect(emptyTrashBtn).toHaveCount(0);
  for (const id of bulkIds) {
    assert.equal((await tool(owner, "read_page", { page_id: id })).status, 404);
  }
  await owner.emulateMedia({ colorScheme: "light" });

  report.cleaned = true;
  complete("Permanent deletion and Empty Trash removed trashed Pages");
  assert.deepEqual(report.errors, []);
} catch (error) {
  report.failure = error.stack || error.message;
  for (const [name, page] of [
    ["owner", owner],
    ["editor", editor],
    ["fresh", fresh],
  ])
    if (page)
      await page
        .screenshot({ path: `${output}/failure-${name}.png`, fullPage: true })
        .catch(() => {});
  throw error;
} finally {
  await writeFile(`${output}/report.json`, JSON.stringify(report, null, 2) + "\n");
  await browser.close();
}
