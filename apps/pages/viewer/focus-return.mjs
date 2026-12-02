// @ts-check
// Where focus goes when the inline composer closes from the keyboard.
//
// The composer's passage can disappear while it is open: a collaborator may
// delete its block. Focus then falls back through the editor that holds the
// Page's current selection, the first surviving editor, and the Page title,
// so it never drops to <body>.

/** The rich-text editor content of block `id` under `root`, if rendered.
 * @param {ParentNode | null | undefined} root
 * @param {string | null | undefined} id
 * @returns {HTMLElement | null}
 */
function blockEditor(root, id) {
  if (!id) return null;
  const blocks = /** @type {Iterable<HTMLElement>} */ (root?.querySelectorAll(".page-block") ?? []);
  for (const block of blocks) {
    if (block.dataset.blockId === id) {
      const content = /** @type {HTMLElement | null} */ (block.querySelector("wg-content"));
      return content;
    }
  }
  return null;
}

/**
 * The element to focus after the composer closes. `blockIds` are tried in
 * order: the draft's block, then the block whose editor holds the current
 * selection. Then the first editor still on the Page, then `title`.
 * Returns null only when none of them is connected.
 * @param {ParentNode | null | undefined} root
 * @param {{ blockIds?: readonly (string | null | undefined)[]; title?: HTMLElement | null }} [options]
 * @returns {HTMLElement | null}
 */
export function focusReturnTarget(root, { blockIds = [], title = null } = {}) {
  for (const id of blockIds) {
    const editor = blockEditor(root, id);
    if (editor?.isConnected) return editor;
  }
  const first = /** @type {HTMLElement | null} */ (
    root?.querySelector(".page-block wg-content") ?? null
  );
  if (first?.isConnected) return first;
  return title?.isConnected ? title : null;
}
