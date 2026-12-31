/**
 * The live tables on a Page, from its host's side (table-access.ts). A table's
 * own object holds its rows and decides who may reach it. This host only keeps
 * which tables it was told of, and tells each one when the Page is permanently
 * deleted, so a table that belongs to the Page is deleted too.
 *
 * The telling can fail or be cut short. The keys say who is still owed, and each
 * goes only once its table answered. The alarm is armed before the deleted record
 * is stored, so whatever is left is told without anybody asking again. A table
 * told twice does nothing the second time.
 *
 * Before that, whoever is asked to confirm the deletion is told which tables go
 * with the Page (`surveyTables`). Only each table knows whether it belongs here or
 * is only shown. A key stays when a table is taken off the Page, so
 * a table that says it isn't here is left out.
 */
import type { DurableObjectState } from "@cloudflare/workers-types";
import { placedTables, placedViews } from "../model/page.ts";
import { readView, type ViewRecordDoc } from "../model/view-record.ts";
import { viewTables } from "../shared/view-dependencies.ts";
import type { PageDoc } from "../types/pages.d.ts";
import { pageState } from "./access.ts";
import { logFailure } from "./auth.ts";
import type { HostEnv } from "./host-env.ts";
import {
  PAGE_GONE_PATH,
  PAGE_LEAVING_PATH,
  PAGE_TABLE_PREFIX,
  type TableLeaving,
} from "./table-access.ts";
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
/** How long one table, and all of them, may take to say what a deletion does to
 * them. Mutable so tests can shorten them. */
export const tableSurveyBounds = { answerMs: 3_000, totalMs: 6_000, concurrency: 25 };
/** The most tables of each kind an answer names. The rest are counted. */
export const NAMED_TABLES = 50;

/** The live tables this Page shows, each once: those with a node of their own,
 * then those a view on the Page reads. `bound` adds the ones only a view that
 * isn't on the Page reads, which may be placed next. */
export function tablesOn(
  page: PageDoc,
  views: { ids(): string[]; doc(viewId: string): ViewRecordDoc | null | undefined },
): { shown: string[]; bound: string[] } {
  const placed = placedViews(page);
  const shown = new Set(placedTables(page));
  const bound = new Set<string>();
  for (const viewId of views.ids()) {
    let view;
    try {
      view = readView(views.doc(viewId), viewId);
    } catch {
      continue;
    }
    for (const table of view ? viewTables(view) : [])
      (placed.includes(viewId) ? shown : bound).add(table);
  }
  return { shown: [...shown], bound: [...bound].filter((id) => !shown.has(id)) };
}

type NamedTable = { table_id: string; title: string };
/** What permanently deleting this Page does to the live tables on it, by table
 * id: those deleted with it, those that stay on another Page, and those that
 * didn't say. */
export type TableSurvey = {
  deleted: NamedTable[];
  staying: NamedTable[];
  unchecked: string[];
};

/** Ask every table on the Page what its deletion would do. Null when it has
 * none, and then nothing was asked or written. */
export async function surveyTables(host: PageTablesHost): Promise<TableSurvey | null> {
  const keys = await owed(host);
  if (!keys.length || !host.metadata) return null;
  const { pageId } = host.metadata;
  const { TABLES: tables } = host.env;
  const until = Date.now() + tableSurveyBounds.totalMs;
  const survey: TableSurvey = { deleted: [], staying: [], unchecked: [] };
  const ask = async (tableId: string): Promise<TableLeaving | null> => {
    if (!tables || Date.now() >= until) return null;
    try {
      const answer = await withTimeout(
        tables.getByName(tableId).fetch(
          new Request(`https://pages.internal${PAGE_LEAVING_PATH}`, {
            method: "POST",
            body: JSON.stringify({ page_id: pageId }),
          }),
        ),
        tableSurveyBounds.answerMs,
        "A live table did not answer",
      );
      if (answer.ok) return (await answer.json()) as TableLeaving;
      await answer.body?.cancel();
      throw new Error(`A live table answered ${answer.status}`);
    } catch (error) {
      logFailure(error, "page-tables");
      return null;
    }
  };
  for (let from = 0; from < keys.length; from += tableSurveyBounds.concurrency) {
    const ids = keys
      .slice(from, from + tableSurveyBounds.concurrency)
      .map((key) => key.slice(PAGE_TABLE_PREFIX.length));
    const answers = await Promise.all(ids.map(ask));
    ids.forEach((table_id, at) => {
      const answer = answers[at];
      if (!answer) survey.unchecked.push(table_id);
      else if (!answer.on) return;
      else if (answer.goes) survey.deleted.push({ table_id, title: answer.title });
      else survey.staying.push({ table_id, title: answer.title });
    });
  }
  return survey.deleted.length || survey.staying.length || survey.unchecked.length ? survey : null;
}

/** A survey as a preview shows it. */
export const shownTables = (survey: TableSurvey, limit = NAMED_TABLES) => ({
  deleted: survey.deleted.slice(0, limit),
  deleted_total: survey.deleted.length,
  staying: survey.staying.slice(0, limit),
  staying_total: survey.staying.length,
  unchecked_total: survey.unchecked.length,
});
/** What a preview token holds of a survey: the tables it said would be deleted,
 * and those it couldn't check. Undefined when there are none, so the token of a
 * Page without them is the one it always was. */
export const tablesBinding = (survey: TableSurvey | null | undefined) =>
  survey && (survey.deleted.length || survey.unchecked.length)
    ? JSON.stringify([survey.deleted.map(({ table_id }) => table_id), survey.unchecked])
    : undefined;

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
