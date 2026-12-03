export const starters = {
  focus: {
    title: "Focus Page",
    preview: "Today’s focus",
    detail: "Plan one decision and the prep it needs.",
  },
  design: {
    title: "Design Doc",
    preview: "Decision to make",
    detail: "Compare two options and record a decision.",
  },
  dashboard: {
    title: "Dashboard",
    preview: "Weekly activity",
    detail: "Explore four weeks of data in a chart and table.",
  },
} as const;

export type StarterId = keyof typeof starters;
export const starterIds = Object.keys(starters) as StarterId[];
export function isStarter(value: unknown): value is StarterId {
  return typeof value === "string" && Object.hasOwn(starters, value);
}

/** Deployments can choose the cards and their order. An empty list hides the picker. */
export function configuredStarters(value: unknown): StarterId[] {
  if (typeof value !== "string") return starterIds;
  return [
    ...new Set(
      value
        .split(",")
        .map((id) => id.trim())
        .filter(isStarter),
    ),
  ];
}
