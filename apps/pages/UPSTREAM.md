[Pages](README.md) syncs directly with plain `@automerge/automerge` (`sync/client.mjs`
and `sync/host.mjs`) against the Automerge build `package.json` pins (nteract's
3.5.0 build; see the [README](README.md)). There is no `automerge-repo`
checkout or upstream patch step.

```sh
pnpm install            # from the repository root
pnpm run setup          # from apps/pages (materializes patched Wordgard 0.7.0)
pnpm test
```

`pnpm run setup` materializes a writable local copy of Wordgard 0.7.0 at
`node_modules/wordgard` (linking its `.pnpm` sibling `node_modules`) and
applies the source-hash-checked fixes in `patch-wordgard.mjs` without mutating
pnpm's store. `test/patch-wordgard.test.mjs` verifies the patched Wordgard
install and `test/setup.test.mjs` covers `setup.mjs`.
