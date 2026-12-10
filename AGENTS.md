# Agent Instructions

## Communication

Write like you're talking with a colleague: use everyday language, precise
technical terms, and enough evidence to explain the result and its limitations.
Keep shared writing guidance here; subsystem guides should add only what their
task needs. Preserve required fields in structured outputs and record templates.

## Start here

- Confirm the worktree, branch, and existing diff before editing.
- Read the nearest `AGENTS.md` for every file you change. Claude also loads
  matching rules from `.claude/rules/`; other tools should inspect those rules
  when they apply.
- Use the repository skills in `.agents/skills/` for subsystem workflows.
  Claude sees the same skills through `.claude/skills`.
- Run `cargo xtask help` for the current build and test commands. If Cargo is
  unavailable, follow the tool recovery guidance below before proceeding.
- Discover files from the checkout. Keep paths in this guide only when they are
  canonical entry points; do not maintain subsystem file inventories here.

## Products and shared projects

This monorepo contains nteract notebooks, Pages, and reusable libraries and
runtime services. People and AI agents work on the same live Automerge content
in both products. Name the product and its state owner when describing a change.

- **nteract notebooks** are for code execution, data exploration, and rich
  outputs, with desktop and hosted browser apps. The `runtimed` daemon owns
  kernels, execution, outputs, and save/recovery behavior. Desktop, cloud, and
  programmatic clients use the same notebook and runtime protocols.
- **Pages** is a product for rich collaborative documents: prose, images,
  diagrams, tables, task lists, interactive dataframes, and passage comments.
  It is notebook-like, with its own editor, document model, host, HTTP API, and
  MCP server. Pages currently displays code; notebooks execute it. Projects
  organize Pages. Its source is in `apps/pages` (in the root pnpm workspace); start with
  the [Pages guide](apps/pages/README.md) and
  [scoped instructions](apps/pages/AGENTS.md).
  Pages work starts at [DIRECTION.md](apps/pages/DIRECTION.md).
- **Sift** is the data explorer and table UI used by notebooks and Pages, also
  available as a standalone library. Start with [its guide](packages/sift/README.md).
- **Runtime and client libraries** support notebook execution and programmatic
  access. **Elements** provides shared UI fixtures and design references.

For notebooks, use `NotebookDoc` for content, `RuntimeStateDoc` for kernel and
execution state, `CommsDoc` for widgets, and `CommentsDoc` for comments. Pages
has its own content and comments documents; notebook schema, wire protocol,
and daemon rules do not automatically apply to them. Describe the implemented
boundary before proposing shared infrastructure.

## Shared packages and outward interfaces

A rule that two products must compute the same way lives in one package under
`packages/`, and each product imports it by package name. Do not import
another app's source tree by relative path, and do not keep a second copy of a
rule in an app.

- `@nteract/identity` holds identity rules: connection scopes, actor colours,
  invite email normalization, and the authenticated-connection type.
- `@nteract/session` holds browser sign-in sessions: the keyring, the server
  session store, and the app session. It is auth code.
- `@runtimed/contract` holds the names a notebook server and its clients agree
  on. It has one entry point for each Rust crate that owns a contract.
- `runtimed` is the notebook client library. It re-exports identity and
  contract names for notebook code. Server code that needs only frame types,
  request shapes, runtime-state types, or scopes imports `@runtimed/contract`.

Each package's `README.md` lists its modules, and its `AGENTS.md` gives the
rules for changing it. Put new shared code in the package that owns the
concept. Start a package when a second product needs the code, not earlier.

What leaves this repository is build output or a published npm package. A
release asset must not carry a workspace source tree. The way packages are
split here is then free to change without breaking a repository that pins a
release.

## Working in the repository

- Inspect the implementation and its tests before changing behavior. Do not
  infer a contract from a type name, UI symptom, or stale document.
- For frontend or product-surface work, use the `frontend-dev` skill and follow
  the nearest subsystem guide. Shared notebook UI should behave the same in
  desktop and cloud unless the host difference is intentional.
- Automerge documents hold shared content; runtime and host services own their
  respective execution, authorization, and catalog state. React state is for
  local UI state, not a second copy of shared document or runtime state.
- Use `docs/README.md` to find maintained design and operations documents.
  Keep temporary investigation notes in `.context/`. Do not add a permanent
  document for notes that belong only to the current patch or PR.

## Development environment

Use working tools as-is. If Cargo is missing from `PATH`, source
`${CARGO_HOME:-$HOME/.cargo}/env` if it exists, then retry from the repo root.
Repeat this in fresh shells that need Cargo. If tools or build dependencies are
still missing, install what the task needs within existing permissions and
retry validation; routine setup needs no extra confirmation when permitted.
Honor `rust-toolchain.toml` and leave working installations, shell profiles, and
global toolchain defaults alone. See `CONTRIBUTING.md` for platform prerequisites.
Only report validation blocked after attempting recovery, with the failing
command, error, and checks left unverified.

For notebook and runtime work, use `nteract-dev` against this worktree. The
`nteract` and `nteract-nightly` servers are for inspecting installed builds, not
source changes. If `nteract-dev` is unavailable, use `cargo xtask`; do not
substitute an installed notebook server. Full server details are in the scoped
MCP rules.

Pages is in the root pnpm workspace and runs on a local celld server. Follow its
scoped guide for setup and validation; `cargo xtask dev` starts the notebook app.

For desktop source work, use `cargo xtask dev` for the worktree-local daemon
and hot-reload app. It stops the daemon it started when the app exits. Use
`cargo xtask dev status` to identify this worktree's app and daemon, and
`cargo xtask dev focus` to activate its app. On macOS, accessibility automation
must select the reported `Automation PID`, not resolve `nteract` by name.

After changing Tauri bootstrap or listener setup, use `cargo xtask dev --fresh`
to reset and relaunch this worktree's app and daemon. Use
`cargo xtask dev reset` when a clean stop is needed without relaunching. Reserve
`cargo xtask notebook` for an app-only loop when the worktree daemon is already
managed separately. These commands derive and export the worktree namespace;
`direnv allow` is still useful for an interactive shell but is not required for
xtask isolation.

New worktrees are prepared by `scripts/worktree-setup.sh`. It runs from the
Claude Code session and subagent hooks, which covers a subagent's isolated
worktree, and from the Codex worktree setup script. It allows `.envrc` in direnv
and replaces Git LFS pointer files with their content, from the local LFS store
when the objects are there. Run it yourself in a worktree created another way,
such as `git worktree add`; it reports each step and exits non-zero if LFS files
are still pointers.

The direnv step allows `.envrc` only while the file matches main. If direnv
reports `.envrc` as blocked after a checkout, the file differs from main: read
it, and leave the decision to run `direnv allow` to the developer. Keep `.envrc`
self-contained; it must not source checkout files or add checkout directories to
`PATH`.

Before every commit, run:

```bash
cargo xtask lint --fix
```

It installs what it needs in a new worktree: JS dependencies through the
pinned pnpm, and its own Python environment under `target/`. Run the whole
command; do not substitute a single-file `vp check`. If it fails before
linting, report the failing step and its output.

Run the narrow tests for the code you changed, then widen verification when the
risk or subsystem guide calls for it. Use the `testing` skill for repository
test workflows.

Desktop dev commands open a GUI and block until it quits. Let the developer run
them from their own terminal unless the task explicitly requires live desktop
validation.

## Commits and reviews

Use [Conventional Commits](CONTRIBUTING.md#commit-message-format) for commit
and PR titles.

For reviews started on a developer workstation, use the repository-independent
Kilo review workflow. Give reviewers
`.agents/reviewers/nteract-code-review-rubric.md`, define the exact review
target and mutation boundary, and verify every finding against the checkout.
Model findings are advisory. After a fix, rerun the relevant checks before
calling the review clear.

Run the review with an installed reviewer agent, not a general one:

```bash
kilo run --agent kilo-review --model kilo/thinkingmachines/inkling-2-small "<target, mutation boundary and lens>"
```

The reviewer runs on Inkling Small 2. Pass `--model` on every run, so the model
is on record and does not depend on the machine's Kilo default. A machine may
also pin it with a `model:` line in the reviewer agent's own frontmatter. If
Inkling Small 2 wrote the change under review, pick a different model for that
review. A review comes from a different model than the one that wrote the change.

`kilo-review` denies edits in its own configuration and may run the builds and
tests its allowlist names. `kilo-review-source-only` reads files and never
executes anything. A general agent such as `ask` is read-only by prompt alone,
so do not use one for a review. `kilo agent list` shows what is installed; if
neither reviewer agent is, say so instead of substituting another.

The reviewer can run only the command forms its allowlist names, such as
`pnpm test` or `cargo test`. Give it a test command in one of those forms, or
run the tests yourself and tell it the result. Its report ends the output;
the tool calls and file contents ahead of it are not findings.

### Merging

`main` merges through a merge queue. A pull request cannot be merged directly.

- Queue a pull request with `gh pr merge <number> --squash --auto`. It enters
  the queue when its required checks pass, and the queue squash-merges it.
- Main requires four checks, all jobs of the Build workflow: `Lint & Format`,
  `JS Tests & Benchmarks`, `Build shared UI artifacts`, and `Pages typecheck`.
  The queue runs them again on the commit it would put on `main`.
- `Pages typecheck` runs `tsc` and then the Pages build, so a bundle rule such
  as the home route's size ceiling fails the queue. It is gated on the `pages`
  path filter in `build.yml`: `apps/pages`, the workspace packages Pages
  resolves, the root `package.json`, lockfile and workspace manifest, and the
  shared style tokens. A change that touches none of them leaves it skipped,
  and GitHub counts a skipped required check as passed. `Lint & Format` also
  starts on that filter, so a Pages-only change is formatted and linted too.
- Once review is complete, you have merge authorization, and the relevant fast
  PR checks pass, queue the PR. For Pages, check the native test shards and
  release package checks. Investigate any known relevant failure. Pending
  trailing canaries can finish after queueing.
- Only Build runs in the queue. Full Pages browser E2E runs on relevant pushes
  to `main`. Add `ci:pages-e2e` to run the suite on the PR and on later
  pushes while labeled. If the merge decision depends on that result, wait
  for it before queueing. Otherwise, queue once the relevant fast checks pass.
  Before promoting Pages, confirm both Pages experiment and Pages browser E2E
  passed for the exact source SHA on `main`.
- In `build.yml`, required lanes (`Lint & Format`, `Pages typecheck`, `Build
  shared UI artifacts`, `JS Tests & Benchmarks`) have no `merge_group`
  exclusion (`build-ui` reuses the PR path via `needs.changes.outputs.pr_like`);
  non-required lanes skip `merge_group` so queue entries do not leave
  non-blocking runners burning after a PR merges. Do not test
  `github.event_name` against `pull_request` in a lane.

### Kilo review authorization

This is a public, open-source repository. The maintainer explicitly authorizes
agents to send this repository's source, documentation, tests, and proposed
diffs (including uncommitted changes) to Kilo and its configured model providers
for code review. Do not ask for confirmation again for that scoped use.

This permission excludes credentials, secrets, private environment files,
production data, user documents, and unrelated private files. Keep reviews
source-read-only and follow the review workflow above. Use an existing working
Kilo installation and reviewer configuration; this permission does not authorize
global tooling installations or configuration changes.

## Repository-wide rules

### Model async state as explicit state machines

This applies to frontends, Workers and Durable Objects, and the daemon alike.
Give each lifecycle (session, connection, document, operation, reservation) a
named set of states and events, and one pure transition function with guards.
Run effects at the edge, after the transition. Ad-hoc flags, pending maps and
epoch counters spread across methods are not a substitute.

- Every async step that can be interrupted is its own state, such as
  `persisting` before `installed`. A retry or restart resumes from the persisted
  state; it never replays a reported success.
- Writes that cross an owner boundary carry the owner's revision as a fence, so
  a late write cannot undo a newer transition. Examples: another Durable Object,
  D1, or the daemon.
- In TypeScript and JavaScript, use RxJS for streams such as connections,
  reconnects, backoff, timers and ordered writes. Follow the Reactive State
  section of the `frontend-dev` skill.
- Use Rust, compiled to WASM where it runs in the browser or a Worker, when it's
  the better fit. Codecs, projections and shared invariants are typical cases.
- Test the transition function over every state and event, and add virtual-time
  tests for timers and interleavings.

### Do not hold Tokio locks across `await`

Keep a `tokio::sync::Mutex` or `RwLock` guard inside a synchronous block so it
is released before `.await`. Use block scope rather than `drop()`; CI checks
this with `cargo test -p runtimed --test tokio_mutex_lint`. Prefer owned state
in `select!` loops and `std::sync::Mutex` for sync-only access.

### Execute synced notebook cells

Execution tied to notebook state must reference a synced `cell_id`. Create or
edit the cell in the Automerge document, wait for sync when needed, and execute
by `cell_id`. Do not send a separate code string that can differ from the live
notebook seen by other peers.

### Preserve notebook dependency metadata

Use the notebook MCP tools to create notebooks with dependency metadata; the
schema is internal. Test fixtures that need dependencies store them at
`metadata.runt.uv.dependencies`.
