// @ts-check
import activity from "data/activity";
import { createElement as h, useState } from "react";
import { createRoot } from "react-dom/client";
import { ChoiceGroup } from "activity-controls";

/** @param {unknown} value
 * @returns {value is Record<string, number>}
 */
function isCounts(value) {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    Object.values(value).every((count) => typeof count === "number")
  );
}

/** @param {{counts: Record<string, number>}} props */
function Roles({ counts }) {
  const [role, setRole] = useState("Readers");
  return h(
    "div",
    null,
    h(ChoiceGroup, {
      label: "Activity type",
      value: role,
      onChange: setRole,
      options: Object.keys(counts).map(/** @returns {[string, string]} */ (role) => [role, role]),
    }),
    h(
      "p",
      { style: { marginTop: "0.75rem" }, "aria-live": "polite" },
      h("strong", { style: { fontSize: "1.7rem" } }, counts[role]),
      " people ",
      role === "Readers" ? "read a Page" : "edited a Page",
      " in the example week.",
    ),
  );
}

/** @param {{el: HTMLElement; signal: AbortSignal}} props */
export async function render({ el, signal }) {
  const value = await activity.json();
  if (
    typeof value !== "object" ||
    value === null ||
    !("counts" in value) ||
    !isCounts(value.counts)
  )
    throw new Error("Expected activity counts by role");
  const counts = value.counts;
  signal.throwIfAborted();
  const root = createRoot(el);
  root.render(h(Roles, { counts }));
  return () => root.unmount();
}
