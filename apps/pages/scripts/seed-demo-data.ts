// What `pnpm run seed` (seed-demo.ts) makes. A scenario is a screen worth
// looking at with real-shaped data: the people who own Pages in it, each
// Page's Markdown and the role the viewing account gets. The people are the
// local issuer's dev users (packages/local-oidc LOCAL_DEV_USERS). Add a
// scenario here; the script takes its name as an argument.

export type DemoRole = "viewer" | "commenter" | "editor";
export type DemoPage = { title: string; markdown: string; role: DemoRole };
export type DemoPerson = { email: string; pages: DemoPage[] };
export type DemoScenario = {
  /** One line on what the scenario shows. */
  summary: string;
  /** Where to look once it is seeded. */
  path: string;
  people: DemoPerson[];
};

// Five shapes a Page takes, so the cover cards differ: prose with a list,
// a task list, a table, code, and a quote with steps.
const BODIES: readonly ((title: string) => string)[] = [
  (title) =>
    `## Rewrite once, then rank\n\nA query with a typo returns nothing. People retry three times, then give up and ask in chat.\n\n- Rewrite once\n- Then rank\n\n${title}`,
  (title) =>
    `## Standup\n\n- [x] Roll back the cache change\n- [ ] Read the eviction paper\n\n${title} notes follow.`,
  (title) =>
    `## Where the panel landed\n\n| Vote | Count |\n| --- | --- |\n| Strong yes | 4 |\n| Yes | 2 |\n| Not yet | 1 |\n\n${title}`,
  (title) =>
    `## What the runs say so far\n\nThe long tail elsewhere is the cold index shard, not the network.\n\n\`\`\`python\nfor run in runs:\n    print(run.loss)\n\`\`\`\n\n${title}`,
  (title) =>
    `## ${title}\n\n> We decided against the take-home.\n\n1. Screen\n2. Pairing session\n3. Panel\n\nNotes from each round go under the candidate's name.`,
];
const ROLES: readonly DemoRole[] = ["editor", "editor", "commenter", "viewer"];

/** A person and their Pages by title, with a body and a role for each. */
const person = (email: string, titles: readonly string[]): DemoPerson => ({
  email,
  pages: titles.map((title, index) => ({
    title,
    markdown: BODIES[(index + title.length) % BODIES.length](title),
    role: ROLES[index % ROLES.length],
  })),
});

export const SCENARIOS: Readonly<Record<string, DemoScenario>> = {
  // Shared with you: a table that folds, one that wraps to a second row, a
  // short one, a single Page, and an owner the listing does not name.
  shared: {
    summary: "five people share Pages with you, one of them unnamed",
    path: "/?show=shared",
    people: [
      person("quietfox7@localhost", ["Budget draft for the spring"]),
      person("sam@localhost", ["Notes from the offsite, day two"]),
      person("ines@localhost", [
        "Field notes, runs 60 to 74",
        "What the runs say so far",
        "Reading list for the winter break",
        "Cold shard timings",
        "Eviction paper, annotated",
      ]),
      person("priya@localhost", [
        "What the runs say so far",
        "Run 74: learning rate sweep",
        "Interview loop for the search engineer role",
      ]),
      person("dana@localhost", [
        "Thursday 17 December: retro notes",
        "Offer letter draft",
        "Empty state review",
        "Shadowing support: what people type",
        "Onboarding checklist for new hires",
        "Search quality: weekly numbers",
        "Synonyms we rejected, and why",
        "Vendor comparison, round two",
        "Hiring plan for the spring",
        "Query logs: what to keep",
        "Team offsite agenda",
        "Postmortem: the stale index",
        "Roadmap, first half",
        "Synonym table, reviewed",
        "Pricing page copy, second pass",
        "Launch checklist, week of the 21st",
        "Ranking spec: query rewriting and synonyms",
      ]),
    ],
  },
};
