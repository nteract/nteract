// @ts-check
// The writes and listings behind the New Project and Move to… dialogs.
// Each write takes a new nonce, so a retry with the same `attempt` replays
// the receipt instead of writing again.
import { listAllPages } from "./page-list.mjs";
import { listProjectPages } from "./projects.mjs";

/**
 * @typedef {typeof import("./request.mjs").tool} ToolCaller
 * @typedef {{ nonce: string }} WriteAttempt
 * @typedef {Error & { attempt?: WriteAttempt }} AttemptError
 * @typedef {{ target?: string | null; parent_id?: string | null }} MoveForm
 * @typedef {{ project_id: string; title?: string | null }} ProjectSummaryLike
 * @typedef {{ target: string | null; title: string }} MoveDestination
 * @typedef {{
 *   page_id: string;
 *   title?: string | null;
 *   parent_id?: string | null;
 *   project_id?: string | null;
 *   position?: string | null;
 *   shared?: boolean;
 * }} PageChoiceInput
 * @typedef {{ page_id: string; title: string; depth: number }} ParentChoice
 */

/** A write's error, carrying the attempt a retry should replay.
 * @param {unknown} error
 * @param {WriteAttempt} attempt
 * @returns {AttemptError} */
function attemptError(error, attempt) {
  /** @type {AttemptError} */
  const failure = error instanceof Error ? error : new Error(String(error));
  failure.attempt = attempt;
  return failure;
}

/** The attempt a write sends: the one being retried, or a new nonce.
 * @param {WriteAttempt | null | undefined} attempt
 * @returns {WriteAttempt} */
const prepare = (attempt) => attempt ?? { nonce: crypto.randomUUID() };

/** create_project, the same path agents use. Returns its receipt.
 * @param {ToolCaller} call
 * @param {{ title: string; description?: string | null }} form
 * @param {WriteAttempt | null} [attempt]
 * @returns {Promise<any>} */
export async function createProject(call, { title, description }, attempt = null) {
  const keyed = prepare(attempt);
  try {
    return await call("create_project", {
      title: title.trim(),
      ...(description?.trim() ? { description: description.trim() } : {}),
      ...keyed,
    });
  } catch (error) {
    throw attemptError(error, keyed);
  }
}

/** move_page's arguments for a destination: a parent Page, a Project's top
 * level, or Your items (`target` null).
 * @param {string} pageId
 * @param {MoveForm} form
 * @returns {{ page_id: string; parent_id: string } | { page_id: string; project_id: string | null }} */
export function moveArguments(pageId, { target, parent_id }) {
  if (parent_id) return { page_id: pageId, parent_id };
  return { page_id: pageId, project_id: target ?? null };
}

/** move_page. Returns its receipt.
 * @param {ToolCaller} call
 * @param {string} pageId
 * @param {MoveForm} form
 * @param {WriteAttempt | null} [attempt]
 * @returns {Promise<any>} */
export async function movePage(call, pageId, form, attempt = null) {
  const keyed = prepare(attempt);
  try {
    return await call("move_page", { ...moveArguments(pageId, form), ...keyed });
  } catch (error) {
    throw attemptError(error, keyed);
  }
}

/** Destinations for the picker: Your items, then each Project this account
 * owns. list_projects lists only owned Projects in this build. `current`
 * (`{ project_id, title }`), the Page's own Project, is added when the list
 * doesn't have it yet, so the picker never shows Your items while the form
 * holds a Project ID.
 * @param {readonly ProjectSummaryLike[]} projects
 * @param {ProjectSummaryLike | null} [current]
 * @returns {MoveDestination[]} */
export function moveDestinations(projects, current = null) {
  /** @type {MoveDestination[]} */
  const listed = projects.map((project) => ({
    target: project.project_id,
    title: project.title || "Untitled",
  }));
  if (current?.project_id && !listed.some((row) => row.target === current.project_id))
    listed.unshift({ target: current.project_id, title: current.title || "This Project" });
  return [{ target: null, title: "Your items" }, ...listed];
}

/**
 * Pages a moved Page could go under at a destination: owned, not the moved Page or one of
 * its sub-pages. Rows are `{ page_id, title, depth }` in tree order.
 * @param {readonly PageChoiceInput[]} pages
 * @param {string} movingId
 * @returns {ParentChoice[]}
 */
export function parentChoices(pages, movingId) {
  const owned = pages.filter((page) => !page.shared);
  const ids = new Set(owned.map((page) => page.page_id));
  /** @type {Map<string | null, PageChoiceInput[]>} */
  const children = new Map();
  for (const page of owned) {
    const parent = page.parent_id && ids.has(page.parent_id) ? page.parent_id : null;
    let bucket = children.get(parent);
    if (!bucket) {
      bucket = [];
      children.set(parent, bucket);
    }
    bucket.push(page);
  }
  /**
   * @param {PageChoiceInput} a
   * @param {PageChoiceInput} b
   */
  const order = (a, b) =>
    (a.position ?? "") === (b.position ?? "")
      ? (a.title || "").localeCompare(b.title || "")
      : (a.position ?? "") < (b.position ?? "")
        ? -1
        : 1;
  /** @type {ParentChoice[]} */
  const rows = [];
  /**
   * @param {string | null} parent
   * @param {number} depth
   */
  const visit = (parent, depth) => {
    for (const page of (children.get(parent) ?? []).sort(order)) {
      // The moved Page and its subtree can't hold it.
      if (page.page_id === movingId) continue;
      rows.push({ page_id: page.page_id, title: page.title || "Untitled", depth });
      if (depth < 8) visit(page.page_id, depth + 1);
    }
  };
  visit(null, 0);
  return rows;
}

/** The Pages at a destination, as parent choices.
 * @param {ToolCaller} call
 * @param {string | null} target
 * @param {string} movingId
 * @returns {Promise<ParentChoice[]>} */
export async function loadParentChoices(call, target, movingId) {
  /** @type {PageChoiceInput[]} */
  const pages =
    target === null
      ? ((await listAllPages(call)).pages ?? []).filter(
          (/** @type {PageChoiceInput} */ page) => !page.project_id,
        )
      : await listProjectPages(call, target);
  return parentChoices(pages, movingId);
}
