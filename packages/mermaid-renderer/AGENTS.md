# @nteract/mermaid-renderer

Scope: `packages/mermaid-renderer/**`.

- Generated SVG must always pass through `sanitizeMermaidSvg`'s DOMPurify and CSS allowlist policy with links and external image URLs disabled.
- Export every public name from `src/index.ts`.
- Run `pnpm test` (`mermaid-renderer.test.ts`, `MermaidDiagram.test.tsx`) and `pnpm --filter @nteract/pages run typecheck && pnpm --filter @nteract/pages run build` after changes.
