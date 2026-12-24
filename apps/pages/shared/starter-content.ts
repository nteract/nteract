// What each starter Page holds, and the words the "Get started" screen puts
// beside it. The Worker writes a copy from `parts` (worker/starter-pages.ts)
// and the screen draws the same `parts` as its preview (viewer/GetStarted.tsx),
// so the preview is the Page a copy opens. Every name, number and place here
// is invented.
import type { StarterId } from "./starter-pages.ts";
import type { StarterContent, StarterPart } from "./starter-parts.ts";

const md = (markdown: string): StarterPart => ({ kind: "markdown", markdown });

const SIGNUP_SOURCES = ["Invited", "Search", "Referred"];

const weekly: StarterContent = {
  prompt: "Make a Page on last month’s signups: a chart by week, split by how people found us.",
  reads: "signups.csv in your folder",
  sources: [{ source_id: "signups", name: "Signups by week", asset: "signups.csv" }],
  views: [
    {
      view_id: "signups_by_week",
      title: "Signups each week, by how people found us",
      data: { signups: { source_id: "signups" } },
      spec: {
        data: { name: "signups" },
        transform: [
          { fold: SIGNUP_SOURCES, as: ["Source", "Signups"] },
          { calculate: `indexof(${JSON.stringify(SIGNUP_SOURCES)}, datum.Source)`, as: "order" },
        ],
        mark: { type: "bar", cornerRadius: 2 },
        encoding: {
          x: { field: "Week", type: "ordinal", title: null, axis: { labelAngle: 0 } },
          y: { field: "Signups", type: "quantitative", title: "Signups" },
          color: {
            field: "Source",
            type: "nominal",
            title: null,
            sort: SIGNUP_SOURCES,
            legend: { orient: "top" },
          },
          order: { field: "order", type: "quantitative" },
          tooltip: [
            { field: "Week", type: "ordinal" },
            { field: "Source", type: "nominal" },
            { field: "Signups", type: "quantitative" },
          ],
        },
      },
    },
  ],
  parts: [
    { kind: "view", view_id: "signups_by_week" },
    md(`Signups rose every week, from 69 in week 1 to 162 in week 7. <mark data-color="yellow">Search passed invitations in week 7</mark> and is now the largest source.

## What changed

- **Invitations** have levelled off near 60 a week. Most teams on the first list have answered.
- **Search** grew by about eight a week after the help pages were indexed in week 2.
- **Referrals** follow search by a week or two: people who find us tell someone.

## The numbers

The chart and this table read the same file, \`signups.csv\`. Replace the file and both follow.`),
    { kind: "dataframe", source_id: "signups", title: "Signups by week" },
    md(`## This week

- [x] Check the week 7 search count against the raw log
- [ ] Find which pages search visitors land on first
- [ ] Ask the five largest referrers how they heard of us
- [ ] Add week 8 on Monday`),
  ],
};

const decision: StarterContent = {
  prompt:
    "Make a Page that compares invites with open sign-up, from our planning notes, and recommend one.",
  reads: "the planning notes in your repo",
  parts: [
    md(`The beta opens next month and needs one way in. <mark data-color="green">Decided: invites first.</mark> We look again after wave four.

## The two options

| | Invites | Open sign-up |
|---|---|---|
| **Reach** | <span data-text-color="orange">Small</span>: about 60 teams a week | <span data-text-color="green">Wide</span>: anyone with the link |
| **Support load** | <span data-text-color="green">Calm</span>: we know who is coming | <span data-text-color="red">Heavy</span>: could triple overnight |
| **Signal** | <span data-text-color="green">Clean</span>: every team has a named contact | <span data-text-color="orange">Noisy</span>: many accounts never come back |
| **Cost to reverse** | Low: add a link later | High: a door is hard to close |

## What we weighed

1. **Support is the limit.** Two people answer questions today. Each invited team needs about an hour in its first week, so sixty teams is already most of their time.
2. **Fewer teams teach us more.** With a named contact we can ask why a team stopped. With open sign-up we would only see that it did.
3. **Reach can wait.** Nothing we plan for the next two months depends on a large number of accounts.

> I would rather have forty teams we can call than four hundred we can’t.
>
> Priya, support

## Decision

Invites first, in waves of twenty teams, one wave a week. Tomas owns the list. A waitlist form collects everyone else, so the reach is not lost, only delayed.

## What would change it

- [ ] Support answers within a day for two weeks running
- [ ] Half of the invited teams make a second Page
- [ ] The waitlist passes 500 teams

When two of these are true, we open sign-up to the waitlist.`),
  ],
};

const REGIONS = ["North", "East", "South"];
const warm = (region: string, shares: number[]) =>
  shares.map((share, index) => ({ Minute: index + 1, Region: region, Warm: share }));

const research: StarterContent = {
  prompt:
    "Make a Page for the latest test run from the logs: what we changed, the result, and what to try next.",
  reads: "the run logs on your machine",
  views: [
    {
      view_id: "warm_share",
      title: "Requests served from a warm cache, by minute",
      spec: {
        data: {
          values: [
            ...warm("North", [20, 40, 62, 74, 82, 86, 88]),
            ...warm("East", [12, 22, 44, 60, 70, 76, 80]),
            ...warm("South", [8, 12, 18, 30, 38, 52, 58]),
          ],
        },
        mark: { type: "line", point: true },
        encoding: {
          x: { field: "Minute", type: "quantitative", title: "Minutes after start" },
          y: {
            field: "Warm",
            type: "quantitative",
            title: "Served warm (%)",
            scale: { domain: [0, 100] },
          },
          color: {
            field: "Region",
            type: "nominal",
            title: null,
            sort: REGIONS,
            legend: { orient: "top" },
          },
        },
      },
    },
  ],
  parts: [
    md(
      `Run 41 gave the cache twelve minutes to warm up instead of five, in three regions. North and East settle sooner than in run 40. <mark data-color="yellow">South still lags</mark>: after seven minutes only 58% of its requests are served warm.`,
    ),
    { kind: "view", view_id: "warm_share" },
    md(`## What changed

| Setting | Run 40 | Run 41 |
|---|---|---|
| Warm-up window | 5 min | 12 min |
| Regions | North, East | North, East, South |
| Traffic replayed | 10% | 10% |

\`\`\`sh
bench warmup --window 12m --regions north,east,south --replay 0.1
\`\`\`

## Result

Share of requests served warm at minute seven:

| Region | Run 40 | Run 41 | Change |
|---|---:|---:|---:|
| North | 81% | 88% | <span data-text-color="green">+7</span> |
| East | 72% | 80% | <span data-text-color="green">+8</span> |
| South | n/a | 58% | <span data-text-color="gray" data-variant="light">first run</span> |

Each curve is close to $w(t) = w_\\infty \\left(1 - e^{-t/\\tau}\\right)$. For North and East $\\tau$ is about three minutes. For South it is nearer eight, so a longer window alone will not close the gap.

## Earlier runs

- **Run 40.** Five-minute window, two regions. Showed the warm-up was too short to measure.
- **Run 39.** First replay of recorded traffic. Found the replay tool dropped one request in fifty.
- **Run 38.** Synthetic traffic only. Kept as the baseline.

## Next

- [ ] Rerun South with the cache seeded from East
- [ ] Record which keys South misses most
- [ ] Try a 20-minute window once, to confirm the curve`),
  ],
};

const meeting: StarterContent = {
  prompt: "Make a Page of notes from this morning’s sync: what we decided and who does what.",
  reads: "the transcript in your folder",
  parts: [
    md(`Monday, 10:00. Present: Priya, Tomas, Lena, Sam. Notes by Lena.

## Decided

- <mark data-color="green">The second invite wave goes out on Wednesday</mark>, to the next twenty teams on the list.
- Synonyms in search stay off until the survey says people want them.
- The launch date is not set today. It waits for the survey.

## Agenda

### 1. Invite waves

Wave one: eighteen of twenty teams signed in, and eleven made a second Page. Tomas wants one more week before a larger wave. Priya is fine with twenty more now, because support was quiet. Agreed on twenty.

### 2. Weekend cover

Nobody is on call this weekend. Sam can take Saturday. Sunday is open.

### 3. Synonyms

Lena showed three searches where a synonym would have helped and two where it would have hurt. Not enough to decide. The survey already asks about search, so we wait for it.

### 4. Launch date

Moved to next week.

## Tasks

- [x] Send wave one a thank-you note (Priya)
- [ ] Send the second invite wave on Wednesday (Tomas)
- [ ] Find cover for Sunday (Sam)
- [ ] Share the survey results by Friday (Lena)
- [ ] Bring a launch date proposal next Monday (Tomas)

## Next time

| Topic | Who | Minutes |
|---|---|---:|
| Survey results | Lena | 15 |
| Launch date | Tomas | 15 |
| Wave three list | Priya | 5 |`),
  ],
};

const explainer: StarterContent = {
  prompt:
    "Make a Page that explains how a search query is answered, with a diagram and the code that matters.",
  reads: "the search code in your repo",
  parts: [
    md(`A query passes through four steps before anyone sees a result. This Page follows one query through them, with the code that does the work.

\`\`\`mermaid
flowchart LR
  Q([Query]) --> R[Rewrite]
  R --> C[Find candidates]
  I[(Index)] --> C
  C --> K[Rank]
  K --> A([Top ten])
\`\`\`

## 1. Rewrite

The query is cleaned before it is matched: lower case, extra spaces removed, and a spelling fix when one word is one letter away from a known word.

\`\`\`python
def rewrite(query: str) -> str:
    words = query.lower().split()
    return " ".join(spelling.get(word, word) for word in words)
\`\`\`

\`"Signpus by weak"\` becomes \`"signups by week"\`.

## 2. Find candidates

The index maps each word to the Pages that hold it. A Page is a candidate when it holds every word of the query. This step is fast and not very careful: it usually returns a few hundred Pages.

## 3. Rank

Each candidate gets one score. It mixes how well the words match with how close the meaning is:

$$
s(q, d) = \\alpha \\cdot \\mathrm{bm25}(q, d) + (1 - \\alpha) \\cdot \\cos(e_q, e_d)
$$

Here $e_q$ and $e_d$ are the embeddings of the query and the Page, and $\\alpha = 0.6$. <mark data-color="yellow">Word match counts a little more than meaning</mark>, because people usually search for words they remember reading.

\`\`\`python
def rank(query, candidates, alpha=0.6):
    scored = [
        (alpha * bm25(query, page) + (1 - alpha) * cosine(embed(query), page.embedding), page)
        for page in candidates
    ]
    return [page for _, page in sorted(scored, reverse=True)[:10]]
\`\`\`

## 4. Answer

The ten best Pages are returned with the sentence that matched.

## Where the time goes

| Step | Typical time | What makes it slow |
|---|---:|---|
| Rewrite | 1 ms | Nothing so far |
| Find candidates | 8 ms | Very common words |
| Rank | 35 ms | Many candidates |
| Answer | 4 ms | Long Pages |

Ranking is most of the 48 ms. The cheapest way to make search faster is to send it fewer candidates.`),
  ],
};

const trip: StarterContent = {
  prompt:
    "Make a Page for our three days on the coast: a plan for each day, a map, and a packing list.",
  reads: "the bookings in your folder",
  parts: [
    {
      kind: "image",
      asset: "coast.webp",
      alt: "A drawing of a bay with a lighthouse on a headland",
    },
    md(`Friday to Sunday, four of us, by train. The cottage is in Marlow Bay, ten minutes on foot from the station.

## Day by day

| Day | Morning | Afternoon | Evening |
|---|---|---|---|
| **Friday** | 09:12 train from Central | Walk the harbour, find the cottage | Dinner at the Net Loft, 19:30 |
| **Saturday** | Cliff path to the lighthouse, 6 km | Swim at Sandy Cove | Cook at the cottage |
| **Sunday** | Market in the square, opens 08:00 | Boat round the bay, 13:00 | 17:40 train home |

<mark data-color="yellow">The boat only runs if the wind is under 20 knots.</mark> If it is cancelled, the tide pools at the north end of the bay are the fallback.

## The route`),
    {
      kind: "image",
      asset: "route.webp",
      alt: "A map of the bay showing the station, the cottage, the lighthouse and Sandy Cove",
    },
    md(`## To book

- [x] Train tickets, four seats together
- [x] The cottage, two nights
- [ ] A table at the Net Loft for Friday
- [ ] The boat for Sunday at 13:00

## To pack

- [ ] Walking shoes
- [ ] Swimming things and a towel
- [ ] A rain jacket
- [ ] Sun cream
- [ ] Cards and a book for the train

## Costs

| What | Each | For four |
|---|---:|---:|
| Train, return | 38 | 152 |
| Cottage, two nights | 70 | 280 |
| Boat | 15 | 60 |
| **Total before food** | **123** | **492** |`),
  ],
};

export const starterContent: Readonly<Record<StarterId, StarterContent>> = Object.freeze({
  weekly,
  decision,
  research,
  meeting,
  explainer,
  trip,
});

/**
 * The parts a copy holds. A deployment's own Markdown replaces every
 * Markdown part and the pictures placed among them; the starter's charts and
 * tables follow it.
 */
export function starterParts(id: StarterId, override?: string): StarterPart[] {
  const { parts } = starterContent[id];
  if (override === undefined) return [...parts];
  return [
    md(override),
    ...parts.filter((part) => part.kind === "view" || part.kind === "dataframe"),
  ];
}
