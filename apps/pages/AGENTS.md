# Pages contributor instructions

Pages is feature-complete. The work now is polish and performance: make what
exists faster, steadier and more consistent across desktop and phone. A new
capability, document type or format is a choice for the maintainer, not a
default next step. The implementation and tests establish current behavior.

| Task | Start with |
| --- | --- |
| Current host, viewer, tool behavior | [REFERENCE.md](REFERENCE.md), then the code and its colocated tests |
| Setup and tests | [README.md](README.md#run-locally) |
| Targets and releases | [DEPLOYMENT.md](DEPLOYMENT.md) |

The gate workflow is `authenticated-automerge-spike.yml` ("Pages experiment").
Pages is a product.

The required `Pages typecheck` check runs in the root `build.yml`, gated on the
`pages` path filter there. That lane is install, typecheck and build, with
no tests. It is the one lane that compiles Pages in the merge queue, so the
build's own rules, such as the home route's size ceiling, gate the merge there.
The required `Lint & Format` check runs `vp check` for a Pages change as well.
The native suite and the release package check stay in the gate workflow. The
browser E2E runs in `pages-browser-e2e.yml`.

## Rules for rich-text work

- The Wordgard tree is the only in-memory model. Don't add ProseMirror code,
  dependencies, or PM trees as validators.
- Markdown is an agent-edge format. Never store it or route editor or host
  writes through it.
- Preserve text and marker identity with targeted splices, marks, and per-key
  marker edits. Test broad projection diffs against concurrent edits and
  comment anchors; `A.updateBlock` is not an in-place attribute update.
- Movable order is a map plus fractional `position`. No Automerge lists for it.
  Test tie allocation without overwriting concurrent moves.
- Handle concurrent merge outcomes deterministically without discarding
  content. A decoder's tolerance does not replace host admission checks.
- For a new mark, check both directions. Can the new editor edit an existing
  Page? Can an editor that doesn't recognize the mark edit within and around
  the marked text without stripping it? Save, reopen and check the text and
  feature list. Use a schema feature when safe editing depends on recognizing
  the mark. Keep existing feature IDs and stamps.
- No parity work. Don't compare bytes with an earlier encoder or add
  compatibility matrices. Delete fixtures that pin replaced code; keep tests
  that state behavior.
- Decide reversible engineering choices in the pull request. Bring the
  maintainer a choice when it changes what people can do, who can reach the
  service, where it runs, or what happens to existing documents.

## Rules for document, sync and tool changes

- The host holds the auditable record: hub and spoke, no peer-to-peer sync.
  Sync is plain Automerge sync messages over a WebSocket, with no Repo layer.
  A client's offline edits merge when it reconnects.
- Automerge documents are the only source of truth for content. The host
  syncs a document without understanding its content, and asks the document's
  type module (`type` plus integer `format`) whether a change is admissible.
- To people and agents a Page is one flow of nodes. Blocks are a storage
  detail that bounds per-block work: no tool addresses or returns a block ID.
  Never split existing text into a new block automatically; that detaches
  comments on the moved tail.
- An additive change stays in the document. If editing safely requires
  understanding the addition, stamp a feature on first use; builds without it
  open the Page read-only.
- A structural change gets a new format number and writes a new document from
  the old one, following
  [schema evolution and genesis](../../docs/adr/schema-evolution-and-genesis.md).
- Re-anchoring a comment is a host write. A peer may move a thread's anchor
  only if it wrote the thread
  ([model/comment-authority.ts](model/comment-authority.ts)).
- A request carries nothing the host already knows. Count a tool call's
  envelope as part of its cost; never send signed copies of account, document
  or scope back to the host.
- A retry of a write that landed returns its receipt. An agent never learns
  from a refusal that its own write landed.
- A revision handle belongs to a document, not to a Page. Handles are for the
  agent edge; browsers sync with Automerge heads.
- Tool schemas stay in a portable JSON Schema subset: no `oneOf`, `anyOf`,
  `allOf`, `const` or `$ref`. A test enforces it.

## Ownership

- The Page host owns admission, authorization, persistence and durable
  receipts. Browser replicas and UI state never confer access or prove
  durability. Keep host checks aligned across plain Automerge sync and tool
  writes.
- Pages has a content document and a separate comments document. Notebook
  `NotebookDoc`, `CommentsDoc` and daemon rules don't apply.
- Project members (viewer, commenter, editor) inherit access to every Page in
  the Project. The Project owner owns every Page in it, including Pages an
  editor adds. Only the owner shares, moves or trashes Project Pages. Direct
  and link Page grants inherit downward to active descendants (read, comment,
  edit) and never reach a Page's Project or siblings.
- Every stored fact has one normative home, and each table or key says so where
  it is created. Durable Objects and D1 are both durable, and neither is
  inherently the source of truth. Name which kind of state you are adding:
  - **Normative in a Durable Object, projected into D1.** The Durable Object
    (Page host, Catalog, Project) is the truth and the D1 row is a derived copy
    kept in sync with it, for listing and search. A projection table can be
    cleared and rebuilt; its code never invents data. The `pages_catalog_`
    prefix means this kind.
  - **Normative in D1.** The D1 table is the only copy, with no Durable Object
    behind it (Page tags in `page_tags`, quota rules, memberships,
    invitations, sessions and OAuth grants). Never name it `pages_catalog_*`,
    and no reconcile pass, repair or migration may clear or rewrite its rows.
    The exception is a quota schema migration, which may copy existing rules into a replacement
    table in one transaction. Test that limits and operator notes survive.
    Add a Durable Object only for state with a real-time or single-writer
    need; do not add one to mirror D1 data that needs only REST access.
  - Don't call a table an index, a cache or a projection unless something can
    regenerate it. Say "normative" when nothing can. See
    [Where state lives](DEPLOYMENT.md#where-state-lives).
- Respect observed revisions, conflict scopes and idempotency receipts. A retry
  resumes the recorded operation; it never duplicates a mutation.
- Async lifecycles use the repository's state-machine and RxJS rules. Keep
  local drafts, synced content and host-confirmed persistence distinct.

## Shared source

Pages is in the root pnpm workspace (`@nteract/pages`) and declares shared
workspace packages (`@nteract/identity`, `@nteract/session`,
`@nteract/local-oidc`, `@nteract/output-frame`, `@nteract/sharing-panel`,
`@nteract/mermaid-renderer`) as `workspace:*` dependencies.
Editors and CI read `tsconfig.json` to check workspace source and the renderer
packages’ declarations. esbuild and tsx extend it with `tsconfig.runtime.json`
to load the renderer packages’ JavaScript entry points.

- Import a shared package by name: `@nteract/identity`, `@nteract/session`,
  `@nteract/local-oidc`, `@nteract/output-frame`, `@nteract/sharing-panel`,
  `@nteract/mermaid-renderer`, `@nteract/sift`. Don't add a relative import
  that leaves `apps/pages`, and don't reach into `apps/notebook-cloud/src`.
  When Pages needs shared code, move it into a package under `packages/` first
  and import the package from both apps.
- **Shared shadcn UI primitives (`@/components/ui/*` and `@/lib/utils`)**: per
  [ADR: Shared UI Primitives](../../docs/adr/shared-ui-primitives-package.md),
  Pages aliases the monorepo's `src/components/ui/*` and `src/lib/utils.ts`
  directly (just as `packages/sift` does) rather than vendoring copies.
  `scripts/browser-tailwind.mjs` compiles only the Tailwind v4 utilities
  referenced by `apps/pages/viewer/` and imported `src/components/ui/*` files
  into `app.css` without preflight, so Wordgard prose styles are untouched.
  Off-home-route stylesheets are injected on demand by
  `scripts/browser-lazy-styles.mjs` rather than inflating render-blocking
  `app.css`. Element resets in `viewer/style.css` sit in `@layer base` below
  Tailwind's `@layer utilities`; existing unlayered viewer classes still outrank
  `@layer utilities`, so migrate an element to Tailwind/shadcn rather than
  layering utility classes onto a legacy unlayered class selector.
- **Design Law**: Pages chrome follows the ratified Design Law in
  [src/components/ui/AGENTS.md](../../src/components/ui/AGENTS.md#design-law-ratified-2026-07-07)
  (`rounded-md` controls/menus, `rounded-lg` dialogs, `rounded-full` status
  `Badge` via `@/components/ui/badge` + `data-tone`, `1px` `--ring` focus with
  no offset, skeleton-first loading, and shipped `FigureControls`/`Tabs`/
  `ToggleGroup`/`Select` primitives instead of hand-styled `<button>` bubble
  selectors). Optional build updates render as a
  compact `.build-update-action` button in `.header-actions` (icon + dot on
  phone widths) with zero vertical shift, escalating to a strip only if reload
  blocks on unsaved edits or the protocol floor rises. Blocking page-level
  banners render in `.status-stack` via `@/components/ui/notice`
  (`variant="strip"`) as full-bleed tinted chrome strips (≤8% `--sev-*` tint,
  1px bottom hairline) aligned edge-to-edge with `.app-header`. Keep
  `.app-header` on `--background` with a 1px bottom hairline above any visible
  strip so header, toolbar, banner and document stay visually distinct. Use
  semantic tokens from
  `src/styles/notebook-tokens.css` (`--background`, `--card`, `--popover`,
  `--border`, `--accent`, `--ring`, `--radius-sm/md/lg`,
  `--shadow-sm/popover/modal/sheet`, `--sev-*`). Do not add new hardcoded hex
  colors, light-only shadows, or legacy aliases (`--surface`, `--canvas`,
  `--paper`, `--line`, `--accent-soft`, `--focus`).

When adding a shared source directory, include all three items in one pull
request:

1. Declare the `workspace:*` dependency in `package.json` (and path mapping in
   both Pages tsconfigs if importing TypeScript source directly).
2. Add it to `scripts/source-fingerprint.mjs`. If Pages uses a file generated
   from it, add what that file is generated from (`SIFT_INPUTS`).
3. Update the path filters in the Pages workflows, and the `pages` filter in
   `.github/workflows/build.yml`.

### Authoring and testing figures

The chrome rules above govern the application and shared controls. Give
authored figures space, light rules and direct labels. Use distinct colors
for peer series, an accent for the focus or a scale for a quantity. Keep
meanings stable across panels. Check that labels, positions, patterns or
line styles still tell the story in grayscale. Inspect both color themes.

Check the target host's `/llms/figures.txt` and `/llms/libraries.txt` before
assuming which imports exist. Look for a Project renderer that already answers
the question. For a new composition, choose the simplest useful form, including
a sentence or table. Plot, Semiotic, Vega-Lite and custom SVG all have a place.
Exercise the actual saved view at phone and desktop widths. Check that readers
can reach key values without hovering and that changing data keeps the right
units, labels and selection.

## Develop and verify

Install workspace dependencies from the repository root (`pnpm install`), then
run the Pages build from `apps/pages`
([Run locally](README.md#run-locally)). Pages uses a pinned workerd and a loopback OIDC
issuer; `cargo xtask dev` doesn't start it.

1. Run the narrow tests for the contract you changed.
2. Run `pnpm run typecheck`, `pnpm test`, and `pnpm run build`. TypeScript checks Pages runtime
   sources, browser assets and build/release entrypoints with `strict` and
   `checkJs`. New runtime modules and browser assets are checked automatically.
   Standalone operator scripts in `scripts/` are included automatically.
   The separate browser-frame entries are listed in `files`. Browser E2E
   harnesses, benchmarks, and their dedicated helpers run in their own suites. The required `Pages typecheck` check runs the
   same `pnpm run typecheck` and `pnpm run build`, so a type error or a failed
   build fails the pull request.
3. Browser changes: run the relevant E2E suites and check wide and narrow
   widths ([Verify changes](README.md#verify-changes)).
4. From the repo root, before committing: `cargo xtask lint --fix`.

A deployment someone made from the
[release package](DEPLOYMENT.md#deployment-neutral-release-package) takes
builds of `main` and can hold documents people use: don't reset it or delete
from it, and say so in the PR when a change stops a stored document from
opening. Confirm which deployment a command addresses before it mutates
anything. Read
[DEPLOYMENT.md](DEPLOYMENT.md) before release work. Local tests don't qualify
a live identity provider or object-store failover.
