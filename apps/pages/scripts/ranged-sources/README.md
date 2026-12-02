# Local module views with ranged Page sources

Run from `apps/pages` after the Pages setup and build. Start the local output
host, then the Page server in another terminal. Each worktree has its own celld storage.

```sh
PAGES_CATALOG_PORT=9447 PAGES_PORT=9917 node scripts/widget-catalog/serve.mjs
PAGES_E2E_ONLY=true PAGES_PORT=9917 PAGES_OUTPUT_FRAME_URL=http://127.0.0.1:9447/frame/v2/ pnpm run dev
```

Generate the synthetic fixture and exercise the view in Chromium.

```sh
uv run scripts/ranged-sources/fixture.py /tmp/pages-ranged-activity.parquet
node scripts/ranged-sources/demo.mjs /tmp/pages-ranged-activity.parquet
```

The demo declares a pinned module entry and one file alias in `data`. The
[entry](activity.mjs) awaits `model.get("activity").parquet()`, an Arrow-style
table the Page decodes from the Parquet file with Sift, and charts the first
project's latest 28 days. The line under the chart reports the archive's row
count, which the demo checks.

`model.get("activity")` is a file object. The parent opens the immutable Page
asset with HEAD for its size and reads nothing more until the view asks. A
separate message port per binding serves each request: `parquet()` has the
parent fetch and decode the file once and transfer a copy of the columns,
`slice(start, end)` reads one range, and `text()` or `json()` read the whole
file. Each HTTP request goes through the existing Page access check. Replacing
the view closes its ports and aborts pending requests. The existing Page upload
limit is 5 MiB.
