# @nteract/sharing-panel

Scope: `packages/sharing-panel/**`.

- Keep this component host-agnostic: no app stores, routes, or host-specific primitives. Hosts supply UI primitives (`SharingPrimitives`) or use `nativePrimitives`.
- Export every public name from `src/index.ts`.
- Run `pnpm test` (`SharingPanel.test.tsx`), `pnpm --dir apps/notebook-cloud test`, and `pnpm --filter @nteract/pages run typecheck && pnpm --filter @nteract/pages run build` after changes.
