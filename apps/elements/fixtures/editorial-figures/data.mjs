import { readFileSync } from "node:fs";

export function readResults(file) {
  return readFileSync(file, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
}

export const story = [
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
