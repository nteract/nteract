// @ts-check
import { scheduledTasks } from "../shared/schedule.mjs";
import { runAuthMaintenance } from "./auth-maintenance.mjs";
import { runUsageMaintenance } from "./usage-store.mjs";

/**
 * @typedef {import("../types/pages.d.ts").PagesEnv} PagesEnv
 * @typedef {{ cron?: string }} ScheduledControllerLike
 * @typedef {Record<string, (env: PagesEnv) => Promise<unknown>>} ScheduledTaskMap
 */

/** @type {ScheduledTaskMap} */
const SCHEDULED_TASKS = {
  usage: (env) => runUsageMaintenance(env),
  auth: (env) => runAuthMaintenance(env),
};

/**
 * Each task runs even when another fails. A failure logs the task and error
 * name only, then the handler rejects so celld retries the occurrence; both
 * tasks are safe to rerun.
 * @param {ScheduledControllerLike | null | undefined} controller
 * @param {PagesEnv} env
 * @param {ScheduledTaskMap} [tasks]
 * @returns {Promise<void>}
 */
export async function runScheduled(controller, env, tasks = SCHEDULED_TASKS) {
  /** @type {Record<string, boolean>} */
  const selected = scheduledTasks(controller?.cron);
  /** @type {string[]} */
  const failed = [];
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
