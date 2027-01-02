// The starter Pages an empty account is offered: their ids, the order a
// deployment gets by default, and how a deployment's configuration names
// them. What each one holds is in starter-content.ts, which only the Worker
// and the lazily loaded "Get started" screen import; this module is small
// enough for the viewer shell.

export const starters = {
  weekly: { label: "Weekly review", title: "Signups by week" },
  decision: { label: "Decision doc", title: "Invites or open sign-up?" },
  research: { label: "Research log", title: "Run 41: warm-up by region" },
  meeting: { label: "Meeting notes", title: "Monday sync" },
  explainer: { label: "Explainer", title: "How a query is answered" },
  trip: { label: "Trip plan", title: "Three days by the coast" },
} as const;

export type StarterId = keyof typeof starters;
export const starterIds = Object.keys(starters) as StarterId[];
export const defaultStarterIds: readonly StarterId[] = Object.freeze([
  "weekly",
  "decision",
  "research",
  "meeting",
  "explainer",
]);
export function isStarter(value: unknown): value is StarterId {
  return typeof value === "string" && Object.hasOwn(starters, value);
}

/**
 * The title of a copy of starter `id`, and of its preview. The example's own
 * title names the example's content, so a copy made from a deployment's
 * Markdown takes the starter's label.
 */
export const starterTitle = (id: StarterId, overridden: boolean): string =>
  overridden ? starters[id].label : starters[id].title;

/**
 * The ids of the three starters this set replaced, and the starter each one
 * became. A deployment's `PAGES_STARTERS`, its `PAGES_STARTER_<ID>_MARKDOWN`
 * variables and a create_page retry may still name one.
 */
export const LEGACY_STARTERS: Readonly<Record<string, StarterId>> = Object.freeze({
  dashboard: "weekly",
  design: "decision",
  focus: "meeting",
});

/** The starter `value` names, by its id or by an id it replaced. */
export function starterId(value: unknown): StarterId | null {
  if (isStarter(value)) return value;
  return typeof value === "string" && Object.hasOwn(LEGACY_STARTERS, value)
    ? LEGACY_STARTERS[value]
    : null;
}

/** Deployments can choose the starters and their order. An empty list hides
 * the screen's examples. An id this set replaced selects its successor. */
export function configuredStarters(value: unknown): StarterId[] {
  if (typeof value !== "string") return [...defaultStarterIds];
  return [
    ...new Set(
      value
        .split(",")
        .map((id) => starterId(id.trim()))
        .filter((id) => id !== null),
    ),
  ];
}

/**
 * The Wrangler variables that can hold a starter's Markdown, in the order
 * they are read: its own, then the one for the starter it replaced.
 */
export function starterMarkdownVariables(id: StarterId): string[] {
  const legacy = Object.keys(LEGACY_STARTERS).filter((old) => LEGACY_STARTERS[old] === id);
  return [id, ...legacy].map((name) => `PAGES_STARTER_${name.toUpperCase()}_MARKDOWN`);
}

/** A deployment's own Markdown for starter `id`, or undefined. */
export function configuredStarterMarkdown(
  env: Readonly<Record<string, unknown>>,
  id: StarterId,
): string | undefined {
  for (const name of starterMarkdownVariables(id)) {
    const value = env[name];
    if (typeof value === "string") return value;
  }
  return undefined;
}

/** What `/api/starters` lists for each starter a deployment offers. `markdown`
 * is the deployment's own text, present only when it set one. */
export type StarterOffer = { id: StarterId; markdown?: string };

/** The offers in a `/api/starters` answer, dropping anything malformed. */
export function readStarterOffers(value: unknown): StarterOffer[] {
  if (!Array.isArray(value)) return [];
  const offers: StarterOffer[] = [];
  for (const item of value) {
    if (item === null || typeof item !== "object") continue;
    const { id, markdown } = item as Record<string, unknown>;
    if (!isStarter(id) || offers.some((offer) => offer.id === id)) continue;
    offers.push(typeof markdown === "string" ? { id, markdown } : { id });
  }
  return offers;
}
