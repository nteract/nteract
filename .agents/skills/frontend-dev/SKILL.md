---
name: frontend-dev
description: Frontend development for nteract UI/product surfaces (Notebook, Pages, Elements, Sift), Design Law & shared shadcn primitives, light/dark visual verification, reactive RxJS/useSyncExternalStore state, WASM projections, desktop hot reload, and ts-rs TypeScript bindings.
---

# Frontend Development

Use this skill for UI/product work across Notebook (`apps/notebook`,
`apps/notebook-cloud`), Pages (`apps/pages`), Elements (`apps/elements`), Sift
(`packages/sift`), and shared components (`src/components/**`), plus TypeScript
reactive state feeding shared UI. For Automerge protocol, daemon/kernel
execution, MCP session lifecycle, or release mechanics, use the subsystem skill
first (`daemon-dev`, `mcp-session-lifecycle`, `automerge-sync`, `execution-pipeline`)
and return here for app integration.

## Quick Reference

| Task | Command |
| --- | --- |
| Desktop hot reload assets | `cargo xtask vite` |
| Desktop dev daemon | `cargo xtask dev-daemon` |
| Desktop app launch (human) | `cargo xtask notebook` (or `--attach`) |
| Desktop full debug build | `cargo xtask build` (`--rust-only` skips UI) |
| Pages typecheck + build | `pnpm --dir apps/pages run typecheck && pnpm --dir apps/pages run build` |
| Pages local visual E2E | `node apps/pages/scripts/local-sharing-e2e.mjs --dashboard` (also `--trash`, `--projects`) |
| Regenerate TS bindings (`ts-rs`) | `cargo test -p runtimed-client --features ts-bindings` |
| Repo lint & format | `cargo xtask lint --fix` |

## Design Law & Shared Primitives

Every product surface shares one token contract (`src/styles/notebook-tokens.css`)
and one shadcn primitive library (`src/components/ui/*`, aliased as
`@/components/ui/*` and `@/lib/utils` per
`docs/adr/shared-ui-primitives-package.md` — never vendor duplicate copies).

Follow the ratified **Design Law** in `src/components/ui/AGENTS.md`:

- **Radius:** controls and menus use `rounded-md` (`--radius-md`); dialogs use
  `rounded-lg` (`--radius-lg`); `rounded-full` is for dots, avatars, thumbs, and
  status `Badge` (`@/components/ui/badge`, `data-tone` semantic tints). Banners
  and choice buttons are not pills; no `rounded-xl`/`rounded-2xl` on shared
  controls or banners.
- **Control primitives:** never hand-style raw `<button>` pill/bubble selector
  rows. Use `FigureControls` (underline default for named figure/scenario
  choices), `Tabs`, `ToggleGroup`, `Select`, and `Badge` (`badgeVariants`) from
  `@/components/ui/*`.
- **Focus:** `focus-visible:ring-1 ring-ring` with no offset on shared Tailwind
  primitives (Pages' plain-CSS `@layer base` uses the matching
  `outline: 1px solid var(--ring); outline-offset: 0`).
- **Semantic tokens only:** read `--background`, `--card`, `--popover`,
  `--foreground`, `--muted`, `--muted-foreground`, `--accent`, `--border`,
  `--input`, `--ring`, `--primary`, `--destructive`, `--danger-action`,
  `--sev-info/warn/ok/error`, and `--shadow-sm/popover/modal/sheet`. Raw hex
  colors, Tailwind palette classes, and light-only shadows are regressions.
- **Elevation & dark mode:** floating popovers, menus, dialogs, and bottom
  sheets use `--popover` + `--shadow-popover` / `--shadow-modal` /
  `--shadow-sheet` (which include dark-mode hairline rims). Destructive filled
  CTAs use `--danger-action` (`bg-danger-action` via `<Button variant="destructive">`)
  so dark-mode contrast clears WCAG AA.
- **Banners & notices:** never wrap notices in full-color or beige/olive panels
  and never use left-border rules on notices (left rules mark code lines only).
  Use `@/components/ui/notice` — full-bleed monochrome chrome strips
  (`variant="strip"`) or neutral cards (`variant="card"`, `border-border` /
  `bg-card` / `--shadow-sm`) with severity carried by the tinted `--sev-*` icon
  badge. For notebook inline notices outside `@/components/ui/notice`, follow
  Design Law #5 (1px tinted border, ≤8% tint, severity in the icon).
- **Loading:** use `<Skeleton>` shimmer rows matching the incoming layout; use a
  spinner only where a skeleton has no room.
- **Adding shadcn primitives:** install with
  `pnpm dlx shadcn@latest add <component> -yo`, remove `"use client"` directives,
  and keep imports compliant with `verbatimModuleSyntax` / `erasableSyntaxOnly`
  so `apps/pages/tsconfig.json` compiles them cleanly.

## Design Exploration & Visual Verification

- Start from real fixture data and existing Elements scenarios over synthetic
  placeholders. When an interaction model is uncertain, prototype in
  `apps/elements` (`components/*-example.tsx`, `content/docs/*.mdx`, linked from
  `app/page.tsx` and `content/docs/index.mdx`), then promote stable primitives.
- Keep desktop-local identity quiet; reserve explicit auth/account chrome for
  cloud surfaces. Separate app chrome (presence, connection, sharing, auth,
  view/edit mode) from document/notebook chrome (execution, runtime, cell
  insertion).
- Describe nteract in concrete system terms in PRs and docs (live documents,
  explicit runtime state, collaboration mechanics); avoid named comparisons to
  other products.
- **Verify visually before opening or queuing any UI PR:**
  - Capture **both light and dark mode** and **both wide (1280px–1440px) and
    narrow (390px)** viewports via Playwright / local `workerd` (`--dashboard`,
    `--trash`, `--projects`) or Elements.
  - Inspect rendered screenshots directly (checking contrast, shadows, wrapping,
    and touch targets) and attach `r2up` comparisons to the PR when visible
    surfaces change.
  - Cover realistic states: populated, empty, loading skeleton, error/refusal,
    and active modals/popovers.

## Pages Product Surface Work (`apps/pages`)

Pages uses plain `esbuild` + `scripts/browser-tailwind.mjs` (Tailwind v4
utilities without preflight so Wordgard prose stays untouched) and shares
`src/styles/notebook-tokens.css` and `@/components/ui/*`:

- **Authored figures:** Apply the chrome rules to the controls around a chart.
  Choose marks, colors and interactions for the reader's question. See
  `apps/pages/AGENTS.md` for the distinction and the hosted guide to test.
- **Cascade boundary:** element resets in `apps/pages/viewer/style.css` live in
  `@layer base` below Tailwind's `@layer utilities`, while legacy viewer classes
  remain unlayered (above `@layer utilities`). Never layer Tailwind utility
  classes onto a legacy unlayered class selector (such as `.primary`,
  `.subtle-button`, or `.library-project-add`) — replace the legacy class rules
  when migrating an element to a shadcn primitive.
- **Never re-introduce retired aliases:** `--surface`, `--canvas`, `--paper`,
  `--line`, `--accent-soft`, and `--focus` are banned (guarded by
  `viewer/theme.test.mjs`).
- **Home-route budget:** `scripts/viewer-chunks.mjs` enforces the critical-path
  JS ceiling (`569.3 KiB`) and `scripts/build.test.mjs` enforces lazy chunk
  isolation. Modals and off-home-route screens (`DialogSurface`,
  `AccountDialogs`, `LibraryList` (the full list and `TrashView`), `PagePicker`,
  `StateScreens`, `GetStarted`)
  must stay dynamically imported behind `LazyDialogBoundary` / `Suspense`, and
  off-home-route stylesheets belong in `scripts/browser-lazy-styles.mjs` rather
  than inflating render-blocking `app.css`.
- **Page-level notices:** render inside `.status-stack` directly under
  `<header>` (via `PageNotices.tsx` behind `page-editor.ts`) so chrome banners
  stay separate from the document prose column.
- **White-label seam:** one Pages build serves every deployment. Keep colors,
  radii, shadows, fonts, brand wordmark, and brand marks driven by the
  `notebook-tokens.css` defaults plus Worker-injected overrides
  (`deployment-theme.ts` for `PAGES_THEME_TOKENS`, `deployment-brand.ts` for
  `PAGES_BRAND_NAME` / `PAGES_BRAND_MARK_*_URL` read by `viewer/brand.ts` from
  `<meta name="pages-brand">`, `empty-state-art.ts` for
  `PAGES_EMPTY_STATE_*_URL`, and `gateway.ts` for `PAGES_STARTERS`) rather than
  hardcoding deployment-specific chrome.
- **Preserve personality:** keep Wordgard editor CSS, empty-state
  artwork, `SessionGate`'s branded welcome, project color accents, and gliding
  agent carets distinct while standardizing structural chrome around them.

## Hosted Notebook Product Surface Work (`apps/notebook-cloud`)

Hosted notebook surfaces are app chrome around notebooks; do not fork cell,
output, rail, toolbar, or execution UI.

### Product Shape

- Keep `/n` useful as a notebook home (continuation, ownership/access state,
  created/open flows, workstation/runtime readiness read together).
- Treat notebook titles as first-class data; degrade untitled notebooks cleanly.
- Share previews and OG metadata must be safe by default: private notebooks
  never leak content through SSR metadata; public notebooks use published,
  revision-safe facts.
- Workstation state belongs to host/app chrome until it becomes the active
  notebook runtime. Hosted compute is owner-only until an explicit execute
  capability exists.
- R2 snapshot bundles and D1 catalog/ACL/revision rows are the durable hosted
  truth; treat Durable Object storage as live-room recovery/cache unless an ADR
  changes that boundary.

### App-Shell Latency

- Avoid first-frame empty states when the route already owns the data; prefer
  server bootstrap or retained state for catalog/list/sharing views.
- Use Automerge for notebook and runtime documents; use host APIs for catalog,
  auth, sharing, and account resources.
- Browser sign-in uses first-party cookies via `@nteract/session`; keep output
  frames on the isolated origin and honor the host's WebSocket auth contract.

### Projection Discipline

- Derive dashboard/list/sidebar summaries in pure projection helpers outside
  React render bodies so components receive stable arrays/objects.
- Consume `CellChangeset` and narrow WASM projections for live notebook content
  rather than full-document rematerialization on every tick.
- Keep API facts structured and host-owned; avoid parsing principal strings,
  display labels, or IDs in React except as compatibility fallback.

## Reactive State and WASM Projection Work

Use this section when editing RxJS or shared-store code (`packages/runtimed/src/*store*.ts`,
`sync-engine.ts`, `observable-store.ts`, `poll.ts`, `src/components/notebook/state/*`,
`apps/notebook/src/lib/notebook-sync-store-bridge.ts`, or
`apps/notebook-cloud/viewer/*store*.ts`).

### State Boundary

- Start from the durable owner (`NotebookDoc`, `RuntimeStateDoc`, `CommsDoc`,
  `CommentsDoc`, or host APIs). React state holds local UI affordances only.
- Prefer WASM-emitted changesets and projections (`CellChangeset`,
  `ExecutionViewChangeset`, `outputIdChanges$`, `commentsProjection$`,
  `notebookSyncApplied$`) over second-pass TypeScript diffs.
- Keep host policy host-owned (D1/ACL/OIDC/session state, Tauri daemon
  lifecycle, filesystem/package-manager access, workstation source facts).

### RxJS Shape

- Keep `Subject`, `BehaviorSubject`, and `ReplaySubject` private; expose
  readonly `Observable` fields via `.asObservable()`.
- Prefer one authoritative subject plus `select(project, equals)` with
  `distinctUntilChanged` and structural comparators when projectors allocate.
- Keep stream logic inside `.pipe()`. Collect manual `.subscribe(...)` bridge
  edges in a `Subscription` and tear them down.
- Match flattening operators to semantics: `switchMap` (latest-only),
  `concatMap` (ordered writes/materialization), `mergeMap` (independent
  expansion), `exhaustMap` (duplicate-submit suppression).
- Put `catchError` inside the inner observable when the outer session stream
  must stay alive. Use `shareReplay` with an explicit `refCount` lifetime.

### React Binding

- Use `useSyncExternalStore` for shared notebook store hooks; adapted
  observables must emit synchronously on subscribe (`BehaviorSubject`,
  `ReplaySubject(1)`, or seeded `shareReplay`).
- Subscribe to the narrowest projected fact needed. After every `await` in
  async materialization, verify live handle/session/auth/endpoint/epoch before
  writing stores; reset paths must invalidate stale writes.
- Add virtual-time tests (`rxjs/testing` / `VirtualTimeScheduler`) for timers,
  throttles, cancellation, and interleavings, plus store-level tests for
  synchronous snapshot seeding, deduped emissions, loaded/default-state gates,
  and stale-write guards. Regenerate or freshness-check WASM artifacts when
  crossing the WASM projection boundary.
- Shared components consume shared stores; host code injects source facts and
  side-effect adapters rather than duplicating projection logic.

### Module-Singleton Source Stores

For non-CRDT async sources (auth, catalog, access requests, workstations) held
in a module-level `ObservableStore` singleton, follow Decision 8
(`docs/adr/frontend-sync-bridge.md`):

- **Named domain hooks via context:** components import domain hooks
  (`useCloudAuthState`, `useHostedCatalogAuth`, `useCloudWorkstationsRegistry`),
  never `store.select(...)` inline or `observable-binding.ts` directly. Resolve
  instances via `useCloudStores()` (`cloud-stores-context.ts`) so tests and
  Elements can mount `CloudStoresProvider`.
- **Check request identity after every `await`:** capture
  `{epoch, auth reference, endpoint}` at request start and discard completions
  if identity changed after any `await`. `dispose`, `reset`, and signed-out
  closed gates bump the epoch and clear owned indicators by reference.
- **Poll & action serialization:** restart after-settle polls via `repeat()`
  with inner `catchError`; route non-overlapping fixed-rate triggers through one
  `exhaustMap`; serialize manual refresh and mutation refetches through a
  dedicated `concatMap` stream.
- **Inject clocks & exhaustively compare fields:** pass `scheduler`, `now`, and
  network ops into `activate(deps)` for virtual-time tests; back each
  `distinctUntilChanged` comparator with a `satisfies Record<keyof T, true>`
  manifest; read `loaded$` to distinguish loading from loaded empty state.

## Desktop Hot Reload & TypeScript Bindings (`ts-rs`)

- **Desktop Vite hot reload:** run `cargo xtask dev-daemon` and `cargo xtask vite`
  (port 5174; set `CONDUCTOR_PORT` across worktrees) in background terminals;
  let the human launch the GUI with `cargo xtask notebook --attach` (or
  `cargo xtask dev` for one-shot setup). See `daemon-dev`,
  `mcp-session-lifecycle`, and
  [CONTRIBUTING.md](../../../CONTRIBUTING.md#mcp-renderer-development) for
  daemon logs, `cargo xtask run-mcp`, and MCP renderer asset watches.
- **Generated bindings (`src/bindings/`):** edit the Rust source gated under
  `#[cfg_attr(feature = "ts-bindings", derive(TS), ts(export))]` and regenerate
  with `cargo test -p runtimed-client --features ts-bindings` (plain `cargo test`
  does not enable `ts-bindings`). Import via `import type { ... } from "@/bindings"`.
