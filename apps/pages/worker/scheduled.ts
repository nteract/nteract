import { scheduledTasks } from "../shared/schedule.ts";
import { runAuthMaintenance } from "./auth-maintenance.ts";
import { runBlockStatsBackfill, type BlockStatsEnv } from "./block-stats.ts";
import { runUsageMaintenance } from "./usage-store.ts";

export type PagesEnv = import("../types/pages.d.ts").PagesEnv;
export type ScheduledControllerLike = { cron?: string };
export type ScheduledTaskMap = Record<string, (env: PagesEnv) => Promise<unknown>>;

const SCHEDULED_TASKS: ScheduledTaskMap = {
  usage: (env) => runUsageMaintenance(env),
  auth: (env) => runAuthMaintenance(env),
  blockStats: (env) => runBlockStatsBackfill(env as BlockStatsEnv),
};

/**
 * Each task runs even when another fails. A failure logs the task and error
 * name only, then the handler rejects so celld retries the occurrence; every
 * task is safe to rerun.
 */
export async function runScheduled(
  controller: ScheduledControllerLike | null | undefined,
  env: PagesEnv,
  tasks: ScheduledTaskMap = SCHEDULED_TASKS,
): Promise<void> {
  const selected: Record<string, boolean> = scheduledTasks(controller?.cron);

  const failed: string[] = [];
  for (const [name, run] of Object.entries(tasks)) {
    if (!selected[name]) continue;
    try {
      await run(env);
    } catch (error) {
      failed.push(name);
      console.warn(
        JSON.stringify({
          event: "pages.scheduled_task_failed",
          task: name,
          error: error instanceof Error ? error.name : "unknown",
        }),
      );
    }
  }
  if (failed.length) throw new Error(`Scheduled maintenance failed: ${failed.join(",")}`);
}
