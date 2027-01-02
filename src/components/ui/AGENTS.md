# UI components (Shadcn + nteract)

Scope: `src/components/ui/**`, `src/components/cell/**`, `src/components/editor/**`, `src/components/outputs/**`.

## Project structure

```
/
├── components.json          ← shadcn configuration
├── tailwind.config.js       ← Tailwind config (covers src/ and apps/)
├── src/
│   ├── components/
│   │   ├── ui/              ← Shared shadcn primitives (Button, Dialog, etc.)
│   │   ├── cell/            ← Cell container, controls, execution count
│   │   ├── editor/          ← CodeMirror wrappers, extensions, themes
│   │   ├── outputs/         ← Output renderers (MediaRouter, AnsiOutput, etc.)
│   │   ├── comments/        ← Commenting UI
│   │   ├── environment/     ← Runtime/package UI
│   │   ├── isolated/        ← Isolated iframe renderer
│   │   ├── markdown/        ← Markdown rendering
│   │   ├── notebook/        ← Notebook-level UI
│   │   ├── notebook-rail/   ← Notebook rail components
│   │   └── widgets/         ← Widget rendering
│   └── lib/utils.ts         ← cn() utility
└── apps/
    ├── notebook/            ← Uses @/* via path alias
    ├── elements/            ← Design-system fixtures & docs
    └── pages/               ← Aliases @/components/ui/* & @/lib/utils (strict tsc)
```

Shared primitives in `src/components/ui/` are consumed directly via path aliases
by `apps/notebook`, `apps/notebook-cloud`, `apps/elements`, `apps/pages`, and
`packages/sift` (per `docs/adr/shared-ui-primitives-package.md`). Keep edits
compliant with `verbatimModuleSyntax` and `erasableSyntaxOnly` (use `import type`
for type-only imports) so `pnpm --dir apps/pages run typecheck` stays green
alongside `tsc -b`.

## Editing components

Edit files in `src/components/` directly. These are local source files owned by this repo. When adding new shadcn primitives, use:

```bash
pnpm dlx shadcn@latest add <component> -yo
```

After installing or updating a shadcn component, remove the `"use client"` directive (irrelevant for Tauri, causes warnings in the isolated renderer build):

```bash
grep -rl '"use client"' src/ | xargs -I {} sed -i '' '/^"use client";$/d' {}
```

## Shared utilities

| Utility | Location | Purpose |
|---------|----------|---------|
| `isDarkMode()` | `@/lib/dark-mode` | Theme detection |
| `ErrorBoundary` | `@/lib/error-boundary` | Fault isolation with resetKeys |
| `cn()` | `@/lib/utils` | Class name merging (clsx + tailwind-merge) |

## Dynamic imports in widgets

Some widget components use dynamic imports Vite cannot analyze. Add `/* @vite-ignore */` to suppress warnings:

```tsx
return import(/* @vite-ignore */ esm);
```

## Troubleshooting

**CSS variables not applying:** Ensure relevant CSS files are imported in `src/index.css`. Verify `.dark` selector matches your dark mode implementation.

**Build errors after shadcn update:** Run `tsc -b` to catch TypeScript errors. Common: missing imports, path mismatches, type mismatches from prop changes.

Use `pnpm` as the package manager for shadcn operations.

## Design law (ratified 2026-07-07)

1. Radius: controls and menus use `rounded-md`; dialogs use `rounded-lg`; `rounded-full` is for dots, avatars, thumbs, and status `Badge` (`@/components/ui/badge`, shadcn Base UI pill style). Banners and choice buttons are not pills, and `rounded-xl`/`rounded-2xl` do not belong in shared UI.
2. Focus: use `focus-visible:ring-1 ring-ring` with no offset everywhere.
3. Chroma carries meaning: component chroma comes from `--ct-*`, `--k-*`, `--live`, `--live-ink`, `--destructive`, `--danger-action`, `--sev-*`, and uv identity. Semantic tinted `Badge` tones (`data-slot="badge"` + `data-tone="muted|success|warning|destructive|info|accent"`, styled once in `src/styles/notebook-tokens.css`) use a borderless soft fill (14% light / 20% dark tint, matching shadcn Base UI badges). Filled destructive buttons use `--danger-action` (`bg-danger-action`) so dark-mode contrast clears WCAG AA. Floating surfaces use `--popover` with `--shadow-popover`/`--shadow-modal`/`--shadow-sheet` (which carry dark-mode hairline rims) and `--shadow-sm` for subtle card lift. Raw Tailwind palette color classes in component code are lint failures.
4. Left rules mark code lines, never notices. The traceback failing-line rule is the sanctioned left-border pattern; banner/card left accents are not.
5. Banners: use `@/components/ui/notice` (`variant="strip"` for full-bleed monochrome chrome bars or `variant="card"` for neutral cards with `--shadow-sm`, severity carried in the tinted `--sev-*` icon badge), or for custom notebook inline notices use a 1px full border tinted from a meaning token, a background tint of 8% or less, small radius, and severity in the icon. Do not use full-color panels.
6. Loading: use skeleton shimmer where content will appear; use a spinner only where a skeleton has no room.
7. Shipped control primitives over hand-styled buttons: never hand-style raw `<button>` pill or bubble selector rows. Use `FigureControls` from `@/components/ui/figure` (underline choice bar by default) for named figure or scenario switches, `Tabs` from `@/components/ui/tabs` for tabbed panels, `ToggleGroup` from `@/components/ui/toggle-group` for compact segmented toggles, `Select` from `@/components/ui/select` for dropdowns, and `Badge` (`badgeVariants`) from `@/components/ui/badge` for status tags.

Sanctioned exceptions:

1. Traceback may use a left rule for the failing code line.
2. Cell insertion ribbons may use directional gradients.
3. Skeleton loading uses a horizontal shimmer gradient over a muted, chroma-free tint (`Skeleton` / `.nb-skeleton`); this is the mechanism convention 6 asks for.
4. Presence green and comment author colors may carry identity.
5. Cell toolbar `backdrop-blur-sm` is the only blur.

Severity aliases:

| Alias | Target |
| --- | --- |
| `--sev-info` | `var(--k-start)` |
| `--sev-warn` | `var(--k-exec)` |
| `--sev-ok` | `var(--live-ink)` |
| `--sev-error` | `var(--destructive)` |
