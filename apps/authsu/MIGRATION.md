# Migrating an Existing Go `authsu` Database

This document covers the SQL schema and `d1_migrations` cutover from the Go `authsu` Worker (migrations `0001..0018`) to `apps/authsu` (flattened `migrations/0001_schema.sql`). Additional cutover sections (runtime, bindings, secrets, verification) will be added as the Rust migration progresses.

## Scope and preconditions

`apps/authsu/migrations/0001_schema.sql` is a flat snapshot of the end state of Go migrations `0001_schema.sql` through `0018_schema_overhaul.sql` (including `STRICT` tables, `recovery_tokens`, canonical `oauth_grants`/`oauth_access_tokens` names, composite ownership foreign keys, and non-recursive `BEFORE DELETE` secret-cleanup triggers). No application tables are altered at cutover.

Do not run `0001_schema.sql` against an existing production database. Instead, reset Wrangler's `d1_migrations` bookkeeping table so it reflects `0001_schema.sql` as already applied.

Before starting:

1. Apply any remaining Go migrations on production (through `0018_schema_overhaul.sql`), then freeze Go schema migrations so nothing past `0018_schema_overhaul.sql` lands mid-cutover.
2. Confirm structural parity between Go's migrations and `apps/authsu/migrations/` from `apps/authsu/`:

   ```sh
   pnpm run oracle:sql diff-schema
   ```

   Expected output:

   ```text
   Schemas match: 19 tables, 57 indexes, 0 views, 13 triggers.
   ```

3. Run all remote Wrangler commands below from a directory whose `wrangler.jsonc` targets the real production database (currently `<repo_root>/../authsu`, binding/name `authsu-prod`), or pass `--config` pointing to it. `apps/authsu/wrangler.jsonc` holds a placeholder `database_id` until cutover.
4. Always pass `--remote` to `d1 execute` / `d1 migrations` — Wrangler v4 defaults to `--local`.

## Backups (D1 Time Travel only)

This cutover relies solely on D1 Time Travel rather than local SQL exports so sensitive production data (account metadata, token hashes, passkey public keys, audit logs) never leaves D1 or lands on local disk.

Time Travel retention is 7 days on Workers Free and 30 days on Workers Paid. It is always on for `version: production` databases and restores:

- `d1_migrations` rows and IDs,
- application rows (including rows removed by `ON DELETE CASCADE` and triggers),
- `sqlite_sequence` counters, and
- schema DDL (tables, indexes, triggers).

Prior bookmarks stay valid after a restore, and every `restore --json` prints `previous_bookmark` so a restore itself can be undone.

Confirm Time Travel is active and record a pre-cutover bookmark in your cutover log:

```sh
npx wrangler d1 info authsu-prod
npx wrangler d1 time-travel info authsu-prod --json
```

Verify `version` is `production` before proceeding.

## Cutover steps

### 1. Turn off the Go Worker

Stop every write path before taking the final bookmark and resetting `d1_migrations`:

- Remove or pause the Go Worker's custom domains/routes (and `workers.dev` route if enabled) so no HTTP traffic reaches it.
- Disable its cron trigger (`*/10 * * * *`) so scheduled cleanup and `profile_pending` sync drains cannot write during cutover.
- Wait for in-flight requests and scheduled invocations to finish.

### 2. Record the quiescent Time Travel bookmark

Now that writers are stopped, capture the bookmark representing the exact stopped state:

```sh
npx wrangler d1 time-travel info authsu-prod --json
```

Save this `bookmark` in your cutover log separately from the pre-stop bookmark.

### 3. Confirm `d1_migrations` matches the exact Go baseline

```sh
npx wrangler d1 execute authsu-prod --remote \
  --command "SELECT id, name, applied_at FROM d1_migrations ORDER BY id;"
```

Verify there are **exactly 18 rows**, starting at `0001_schema.sql` (`id = 1`) and ending at `0018_schema_overhaul.sql` (`id = 18`). If any row differs or a migration past `0018` is present, **stop** and re-sync `apps/authsu/migrations/0001_schema.sql` first.

### 4. Preview the rows that will be removed

Run the guarded `WHERE` clause as a `SELECT` first:

```sh
npx wrangler d1 execute authsu-prod --remote --command "
SELECT id, name FROM d1_migrations
WHERE name <> '0001_schema.sql'
  AND (SELECT count(*) FROM d1_migrations) = 18
  AND EXISTS (SELECT 1 FROM d1_migrations WHERE name = '0018_schema_overhaul.sql')
ORDER BY id;"
```

Confirm it returns rows `2..18` (`0002_agent_profile.sql` through `0018_schema_overhaul.sql`) and does not include row `1` (`0001_schema.sql`).

### 5. Reset `d1_migrations` to `0001_schema.sql`

```sh
npx wrangler d1 execute authsu-prod --remote --command "
DELETE FROM d1_migrations
WHERE name <> '0001_schema.sql'
  AND (SELECT count(*) FROM d1_migrations) = 18
  AND EXISTS (SELECT 1 FROM d1_migrations WHERE name = '0018_schema_overhaul.sql');

INSERT OR IGNORE INTO d1_migrations (name)
SELECT '0001_schema.sql'
WHERE NOT EXISTS (SELECT 1 FROM d1_migrations);"
```

The `WHERE` guards prevent deleting history if the database is not at the exact 18-row `0018_schema_overhaul.sql` baseline. `INSERT OR IGNORE` is a no-op when `0001_schema.sql` is already present at `id = 1` and ensures the row exists otherwise.

### 6. Verify the reset state

```sh
npx wrangler d1 execute authsu-prod --remote \
  --command "SELECT id, name, applied_at FROM d1_migrations ORDER BY id;"
```

Confirm there is exactly **1 row**: `0001_schema.sql`.

Once `apps/authsu/wrangler.jsonc` is updated with the production `database_id` and `database_name`, confirm Wrangler sees no pending migrations from `apps/authsu/`:

```sh
npx wrangler d1 migrations list DB --remote
```

Expected: no unapplied migrations. Future migrations added as `0002_<description>.sql` apply normally from this baseline (with `id` continuing from `sqlite_sequence`, i.e. `19`, which Wrangler does not care about because it matches by `name`).

## Rollback

Keep writers stopped, then restore D1 to the quiescent Time Travel bookmark:

```sh
npx wrangler d1 time-travel restore authsu-prod --bookmark=<QUIESCENT_BOOKMARK> --json
```

Record the `previous_bookmark` from the JSON response in case you need to undo the restore itself.

Verify `d1_migrations` has all 18 rows (`0001_schema.sql`..`0018_schema_overhaul.sql`) again:

```sh
npx wrangler d1 execute authsu-prod --remote \
  --command "SELECT id, name FROM d1_migrations ORDER BY id;"
```

Then re-enable the Go Worker routes and cron trigger. Remember that `time-travel restore` overwrites the database in place and cancels in-flight queries, and only works within your plan's Time Travel retention window.

