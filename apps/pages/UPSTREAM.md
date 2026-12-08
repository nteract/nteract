[Pages](README.md) syncs directly with plain `@automerge/automerge` (`sync/client.ts`
and `sync/host.ts`) against the Automerge build `package.json` pins (nteract's
3.5.0 build; see the [README](README.md)). There is no `automerge-repo`
checkout or upstream patch step.

```sh
pnpm install            # from the repository root
pnpm run setup          # from apps/pages (materializes patched Wordgard)
pnpm test
```

`pnpm run setup` materializes a writable local copy of the pinned Wordgard
main trial (`npm:@nerd-bible/wordgard@0.7.0-1122-gf631d2e`, matching upstream
commit `21f88afae517b15d2df65c2e8092341b8082a48d`) at `node_modules/wordgard`
(linking its `.pnpm` sibling `node_modules`) and applies the source-hash-checked
`#211` fix in `patch-wordgard.mjs` without mutating pnpm's store.
`test/patch-wordgard.test.mjs` verifies the patched Wordgard install and
`test/setup.test.mjs` covers `setup.mjs`.
