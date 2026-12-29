/**
 * The live tables on a Page, from its host's side (table-access.ts). A table's
 * own object holds its rows and decides who may reach it. This host only keeps
 * which tables it was told of, and tells each one when the Page is permanently
 * deleted, so a table whose last Page goes is deleted too.
 *
 * The telling can fail or be cut short. The keys say who is still owed, and each
 * goes only once its table answered. The alarm is armed before the deleted record
 * is stored, so whatever is left is told without anybody asking again. A table
 * told twice does nothing the second time.
 */
import type { DurableObjectState } from "@cloudflare/workers-types";
import { pageState } from "./access.ts";
import { logFailure } from "./auth.ts";
import type { HostEnv } from "./host-env.ts";
import { PAGE_GONE_PATH, PAGE_TABLE_PREFIX } from "./table-access.ts";
import { withTimeout } from "./catalog-index.ts";
import type { NamedDurableObjectNamespace } from "./project-access.ts";

export interface PageTablesHost {
  readonly ctx: DurableObjectState;
  readonly env: HostEnv & { TABLES?: NamedDurableObjectNamespace };
  metadata: import("./page-host-types.ts").PageHostRecord | undefined;
  scheduledAlarmAt: number | null | undefined;
}

/** Mutable so tests can shorten them. */
export const tableReleaseBounds = {
  /** How long one table may take, and a deletion may spend on all of them. */
  answerMs: 5_000,
  purgeMs: 5_000,
  retryMs: 60_000,
  concurrency: 10,
};

const owed = async (host: PageTablesHost, limit?: number) => [
  ...(await host.ctx.storage.list({ prefix: PAGE_TABLE_PREFIX, ...(limit && { limit }) })).keys(),
];

/** When the alarm must next tell a table, or null when none is owed. */
export async function tablesDueAt(host: PageTablesHost): Promise<number | null> {
  if (!host.metadata || pageState(host.metadata) !== "deleted") return null;
  if (!(await owed(host, 1)).length) return null;
  // One that is armed stays where it is, however often this is asked.
  const armed = host.scheduledAlarmAt;
  const now = Date.now();
  return armed && armed > now ? armed : now + tableReleaseBounds.retryMs;
}

/** Arm the alarm when a Page that is about to be deleted has any tables. */
export async function oweTables(host: PageTablesHost) {
  if (!(await owed(host, 1)).length) return;
  const at = Date.now() + tableReleaseBounds.retryMs;
  await host.ctx.storage.setAlarm(at);
  host.scheduledAlarmAt = at;
}

/** Tell every table still owed. One that doesn't answer is left to the alarm,
 * and so is any not reached within `budgetMs`, so none holds up a deletion. */
export async function releaseTables(host: PageTablesHost, budgetMs = Infinity) {
  const started = Date.now();
  const { metadata, env } = host;
  if (!metadata || pageState(metadata) !== "deleted") return;
  const keys = await owed(host);
  if (!keys.length || !env.TABLES) return;
  const tables = env.TABLES;
  const tell = async (key: string) => {
    try {
      const answer = await withTimeout(
        tables.getByName(key.slice(PAGE_TABLE_PREFIX.length)).fetch(
          new Request(`https://pages.internal${PAGE_GONE_PATH}`, {
            method: "POST",
            body: JSON.stringify({ page_id: metadata.pageId }),
          }),
        ),
        tableReleaseBounds.answerMs,
        "A live table did not answer",
      );
      await answer.body?.cancel();
      if (!answer.ok) throw new Error(`A live table answered ${answer.status}`);
      await host.ctx.storage.delete(key);
      return true;
    } catch (error) {
      logFailure(error, "page-tables");
      return false;
    }
  };
  for (
    let from = 0;
    from < keys.length && Date.now() - started < budgetMs;
    from += tableReleaseBounds.concurrency
  )
    await Promise.all(keys.slice(from, from + tableReleaseBounds.concurrency).map(tell));
}
