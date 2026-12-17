[Pages](README.md) syncs directly with plain `@automerge/automerge` (`sync/client.ts`
and `sync/host.ts`) against the Automerge build `package.json` pins (nteract's
3.5.0 build; see the [README](README.md)). There is no `automerge-repo`
checkout or upstream patch step.

The editor is the official [`wordgard`](https://www.npmjs.com/package/wordgard)
npm release, pinned to an exact version in `package.json` and used as
published. Wordgard changes its API between minor versions, so an upgrade needs
a typecheck, the native suite and the editor browser suites.
