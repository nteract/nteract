import { diagramButton } from "./diagram-icons.mjs";

export const COMMENT_ACCESS_EVENT = "pages-comment-access";

/** The count opens an existing thread. The speech bubble starts a new one. */
export function embedDiscussion(actions, kind, comments, target) {
  const doc = actions.ownerDocument;
  const group = actions.appendChild(doc.createElement("span"));
  group.className = "embed-discussion";
  group.setAttribute("role", "group");
  group.setAttribute("aria-label", `${kind[0].toUpperCase()}${kind.slice(1)} comments`);
  const count = group.appendChild(doc.createElement("button"));
  count.type = "button";
  count.className = "icon-button wordgard-diagram-action embed-comment-count";
  count.setAttribute(`data-${kind}-threads`, "");
  const add = group.appendChild(
    diagramButton(`Comment on ${kind}`, "discussion", "embed-comment", doc),
  );
  add.setAttribute(`data-${kind}-comment`, "");

  group.addEventListener("pointerdown", (event) => event.preventDefault());
  count.addEventListener("click", () => {
    if ((comments.count?.(target) ?? 0) > 0) comments.show?.(target);
  });
  add.addEventListener("click", () => {
    if (comments.allowed()) comments.open(target);
  });
  const refresh = () => {
    add.hidden = !comments.allowed();
    const n = comments.count?.(target) ?? 0;
    count.hidden = n === 0;
    group.hidden = add.hidden && count.hidden;
    if (count.textContent === String(n)) return;
    const label = `Show ${n} open comment ${n === 1 ? "thread" : "threads"} on ${kind}`;
    count.setAttribute("aria-label", label);
    count.title = label;
    count.textContent = String(n);
  };
  add.addEventListener(COMMENT_ACCESS_EVENT, refresh);
  refresh();
  return add;
}
