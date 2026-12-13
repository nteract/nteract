import { readFileSync } from "node:fs";
import { request } from "@playwright/test";

const port = Number(process.env.PAGES_PORT || 9894);
if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error("Invalid PAGES_PORT");
const origin = "http://localhost:" + port;
const read = (file) => readFileSync(new URL(file, import.meta.url), "utf8");
const results = read("results.jsonl")
  .trim()
  .split("\n")
  .map((line) => JSON.parse(line));
const showcase = read("showcase.mjs");
const titles = [
  "What changes when a model learns its tools?",
  "What does the extra compute buy?",
  "Three ways to compose a figure",
];
const story = [
  [
    "The training loop",
    "The harness still runs the task. The adapter changes what the model does on its next attempt.",
    "Only the adapter weights change. The base model stays frozen.",
  ],
  [
    "One hour or four?",
    "Within an hour the Pi adapter solves 14.6 percentage points more tasks at least once. Switch to Tokens to see the cost of solving the tasks they share.",
    "The four-hour setting also changes the scoring rule. The token comparison covers 33 shared tasks.",
  ],
  [
    "Choosing practice tasks",
    "A trainer can compare success with failure on the same problem only when a model produces both. Switch models to see how much of the task set offers that contrast.",
    "The middle bars count tasks with mixed results. The numbers below them are pass rates.",
  ],
  [
    null,
    "Which pools supply those mixed results? Follow seta_env as you switch models. Tap a row or use the up and down arrows to inspect its exact split.",
    "Pools are ordered by mean pass rate. Bars count tasks, while the value at right averages the attempts.",
  ],
  [
    "An early peak",
    "The hard mix reaches its best reported score after 16 steps. Eight steps later, the advantage is gone.",
    "The small held-out panel covers roughly 75 tasks. Check the domain split before generalizing.",
  ],
  [
    "Signals during training",
    "Doubling gradient accumulation gives the trainer more groups to compare. Switch to the raw series and move across a trace, or focus it and use the arrow keys.",
    "GA denotes gradient accumulation. The dashed lines show GA 8 and solid lines show GA 16. A dash in the readout means the step was not reported.",
  ],
  [
    null,
    "A token limit can end a rollout before the model finishes. The longer budget roughly halves the mean truncation rate.",
    "The two budgets cover different numbers of training steps.",
  ],
  [
    null,
    "With difficulty filtering, fewer groups finish without a learning signal.",
    "The comparison tracks groups with zero advantage. Lower values leave more opportunities to learn.",
  ],
  [
    "What got flagged?",
    "Only some flagged calls were blocked. Switch to Blocked only to see which signals account for those 166 calls.",
    "The counts cover 943 tool calls across 16 signals.",
  ],
  [
    "Following the cost of a solution",
    "At high reasoning effort the harnesses follow different paths. Compare tokens with tool calls, then check the solve rate.",
    "Smoothed results from 1,103 tasks. Each series starts where the authors report values.",
  ],
  [
    "Hold the budget fixed",
    "Follow the 32k limit across both benchmarks. The adapter has a larger advantage on the harder software tasks.",
    "Output-token limit per task, in thousands. Each score averages three attempts.",
  ],
  [
    null,
    "Changing the base model’s reasoning effort makes the comparison closer on terminal tasks.",
    "Pi uses a different benchmark subset and two attempts. Its scores are not a direct comparison with Oh My Pi.",
  ],
  [
    "How difficulty changes by task",
    "For the full pool just over half the tasks have mixed outcomes. Restrict the sample to code and triage to see what changes.",
    "Adaptive scoring uses three to eight attempts. The middle bins group tasks by pass rate.",
  ],
  [
    null,
    "Switch to language to see how much the aggregate hides. Select a row for exact percentages.",
    "The language breakdown covers code and triage only.",
  ],
  [
    "Training and evaluation",
    "A rising training score does not guarantee the same gain on new tasks. Read the held-out checkpoints alongside the training curves.",
    "Approximate traces reconstructed from the published SVG coordinates. The training curves use exponential smoothing.",
  ],
  [
    "Averaging checkpoints",
    "The averaged adapter improves the two reported scores and uses fewer tokens. Its effect on tool calls varies.",
    "The cwe-bench base figures use logged tokens and turns as the tool-call proxy. Score whiskers approximate the published 95% intervals.",
  ],
  [
    null,
    "Which gains survive uncertainty? The interval for cwe-bench includes zero. The pooled interval does not.",
    "Point estimates are reported values. The 95% interval endpoints are approximate readings from the published chart.",
  ],
];

const client = await request.newContext({ baseURL: origin });
async function call(operation, args) {
  const response = await client.post("/api/tools", {
    headers: { Origin: origin },
    data: { operation, arguments: args },
  });
  if (!response.ok())
    throw new Error(
      operation +
        " failed with HTTP " +
        response.status() +
        " " +
        (await response.text()).slice(0, 300),
    );
  const result = await response.json();
  if (result.error) throw new Error(operation + " failed " + JSON.stringify(result.error));
  return result;
}

try {
  const login = await client.get("/api/auth/login", { maxRedirects: 0 });
  const redirect = new URL(login.headers().location, origin);
  if (redirect.origin !== origin || redirect.pathname !== "/dev/oidc/authorize") {
    throw new Error("Start the local Pages dev server with its built-in issuer.");
  }
  const session = await client.get(redirect.href);
  if (!session.ok()) throw new Error("Local dev sign-in failed");
  const guideText = await (await client.get("/llms/figures.txt")).text();
  const examples = Array.from(guideText.matchAll(/```js\n([\s\S]*?)\n```/g), (m) => m[1]);
  if (examples.length !== 3) throw new Error("Expected three examples in the figures guide.");

  const source = (source_id, name, text, media_type = "text/javascript") => ({
    op: "set_source",
    source_id,
    source_revision: null,
    name,
    text,
    media_type,
  });

  const { project_id, url } = await call("create_project", {
    title: "Editorial figures",
    description:
      "Use the figures module in Project Sources for both articles. Copy it with source_from, then bind a Page JSON source as results for each view. For an outcome chart, start with data-4 in part one. Keep failed tasks hatched, mixed results solid and all passes muted.",
    nonce: crypto.randomUUID(),
  });
  const project = await call("read_page", { project_id, include_content: false });
  const published = await call("edit_page", {
    project_id,
    revision: project.revision,
    nonce: crypto.randomUUID(),
    operations: [source("figures", "Editorial figures · React + Plot", showcase)],
  });
  const rendererRevision = published.result.edits[0].source_revision;
  console.log("Project", url);

  const pages = [];
  for (const title of titles) {
    const page = await call("create_page", { project_id, title, nonce: crypto.randomUUID() });
    pages.push(page);
    console.log(title, origin + "/p/" + page.page_id);
  }
  const links = pages.map(
    ({ page_id }, i) =>
      "[" +
      ["Part one", "Part two", "Component examples"][i] +
      "](" +
      origin +
      "/p/" +
      page_id +
      ")",
  );

  for (const [index, { page_id, revision }] of pages.entries()) {
    // Sources and views have their own revisions. Only the final insert batch edits the Page body.
    const edit = (operations) =>
      call("edit_page", {
        page_id,
        revision,
        nonce: crypto.randomUUID(),
        operations,
      });
    const guide = index === 2;
    const figures = index === 0 ? results.slice(0, 9) : results.slice(9);
    const docs = guide
      ? examples.map((s, i) =>
          source(
            "example-" + (i + 1),
            ["Compare · Plot", "Trace · Semiotic", "Distribution · Plot"][i],
            s,
          ),
        )
      : [
          {
            op: "set_source",
            source_id: "figures",
            source_from: { project_id, source_id: "figures", revision: rendererRevision },
          },
          ...figures.map((d) =>
            source(
              "data-" + d.number,
              "Figure " + d.number + " · " + d.title,
              JSON.stringify(d),
              "application/json",
            ),
          ),
        ];
    const installed = await edit(docs);
    if (!guide) {
      const upstream = installed.result.edits[0].upstream;
      if (upstream?.from !== project_id || upstream.revision !== rendererRevision)
        throw new Error("Article did not use the Project renderer");
    }
    const ops = [];
    const md = (markdown) => ops.push({ op: "insert_markdown", markdown });
    const nav = links.filter((_, i) => index !== i).join("  ·  ");
    md(nav);
    md(
      guide
        ? "Three runnable modules from the [editorial figures guide](" +
            origin +
            "/llms/figures.txt). Open Sources to inspect each entry. The counts here are illustrative."
        : "An interactive reading of [Harness Adapters for All, Now!](https://huggingface.co/blog/harness-adapters-for-all) by Ben Burtenshaw and colleagues. " +
            (index
              ? "Figures 10–17 · Select points on a line with the pointer or arrow keys."
              : "Figures 1–9 · The figures use the authors’ published results. Each caption links to the original."),
    );

    const views = guide ? docs.map((doc, i) => ({ number: i + 1, title: doc.name })) : figures;
    for (const d of views) {
      const n = d.number;
      const view_id = (guide ? "example-" : "figure-") + n;
      await edit([
        {
          op: "set_view",
          view_id,
          title: d.title,
          view_type: "module",
          view_revision: null,
          module: { source_id: guide ? view_id : "figures" },
          ...(guide ? {} : { data: { results: { source_id: "data-" + n } } }),
        },
      ]);
      if (!guide) {
        const [heading, prose] = story[n - 1];
        if (heading) md("## " + heading);
        md(prose);
      } else md("## " + docs[n - 1].name);
      ops.push({ op: "insert_node", type: "view", attrs: { view_id } });
      if (!guide) md("*[Figure " + n + "](" + d.source + "). " + story[n - 1][2] + "*");
    }
    md(nav);
    await edit(ops);
    const saved = await call("read_page", { page_id, views: true });
    if (saved.views.length !== views.length) throw new Error("Unexpected view count on " + page_id);
    console.log("Saved", views.length, "views on", titles[index]);
  }
} finally {
  await client.dispose();
}
