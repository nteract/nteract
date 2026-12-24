# Editorial figures

Run `pnpm --dir apps/elements run dev:local` and open the [Elements gallery](http://localhost:5176/docs/editorial-figures). The catalog uses the same renderer and data as the optional Pages demo below. It works without a Pages server.

## Pages integration

This trial uses a local Pages dev server. The three Pages are connected by links at the top and bottom. The first two hold figures 1–9 and 10–17 from [Harness Adapters for All, Now!](https://huggingface.co/blog/harness-adapters-for-all) by Ben Burtenshaw and colleagues. Each caption links to the authors’ corresponding [public figure](https://huggingface.co/spaces/burtenshaw/harness-adapters-for-all-figures). The third Page runs the three examples in the [local guide](http://localhost:9964/llms/figures.txt) on illustrative data.

### Run locally

Follow [Run locally](../../../pages/README.md#run-locally) to install dependencies, set up and build Pages. Start the dev server with its built-in issuer. From the repository root run

```sh
PAGES_PORT=9964 pnpm --dir apps/pages run dev
```

In another terminal run

```sh
PAGES_PORT=9964 node apps/elements/fixtures/editorial-figures/demo.mjs
```

Open the Project and three Page links it prints. Each run creates a new Project with three Pages under the local dev account and leaves earlier copies alone. Use the same port in both terminals. The default is 9894 if you omit both overrides.

## Try the pieces

- Switch metrics in figure 2. The units, denominator and scoring rule change along with the bars.
- Select a row in figure 4 or 14, then use the up and down arrows to inspect each split. Both articles use the same hatching, fills and labels for outcomes. Open Sources and compare `data-4` with `data-14` to see what changes between articles.
- Switch to raw steps in figure 6. Move over the plot, tap, or focus the plot and use arrow keys to change the readout. Missing scores have a dash.
- Compare the two benchmarks at 32k tokens in figures 11 and 12. The token limit is adjustable in each chart.
- Hover a row in figure 17 for the sample size and approximate confidence interval.
- On the examples Page, open Sources for the standalone Semiotic and Plot snippets.

The surrounding prose and numbered captions are editable Page content. The demo saves `showcase.mjs` as the Project source `figures`. Both articles copy the same revision with `source_from`. Each article supplies its own JSON inputs. Each module view binds its JSON under `results`. The renderers use the hosted figure components, React, Plot and CSS. Semiotic is exercised separately on the examples Page. Changing the Project renderer leaves published copies alone until an author explicitly upgrades them.

The examples reproduce the comparisons, with original layouts and interactions. Values come from the published labels, bar widths and embedded series. Figure 15's curves and the confidence intervals in figures 16–17 are approximate readings of the published SVG coordinates. The figures are intended for presentation experiments.
