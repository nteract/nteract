/**
 * One Durable Object alarm for several jobs. An object has a single alarm, so
 * each job asks this clock instead of the object, and the clock keeps the
 * alarm at the earliest time any of them wants.
 *
 * The times are stored: an object that is evicted with a later job still
 * waiting finds it again when the earlier one's alarm wakes it. A job has one
 * time, and asking again replaces it.
 */
import { migrateObjectSchema } from "./object-sql-schema.ts";
import type { InboxStorage } from "./user-comment-inbox.ts";

export type AlarmJob = "search" | "events";
export type AlarmStorage = InboxStorage & { setAlarm: (at: number) => Promise<void> };

const MIGRATIONS = Object.freeze([
  Object.freeze({
    version: 1,
    name: "catalog_alarms",
    // Normative: when each job wants to run. Losing a row delays its job
    // until something asks for it again.
    statements: Object.freeze([
      // `asked` counts a job's requests, to tell a new one from the one that
      // is running when both name the same millisecond.
      `CREATE TABLE IF NOT EXISTS catalog_alarms (
        job TEXT PRIMARY KEY,
        at INTEGER NOT NULL,
        asked INTEGER NOT NULL DEFAULT 1
      )`,
    ]),
  }),
]);

/** The wait before a job that threw runs again. */
export const ALARM_RETRY_MS = 60_000;

export class CatalogAlarm {
  declare storage: AlarmStorage;
  declare now: () => number;
  #ready = false;

  constructor(storage: AlarmStorage, now: () => number = () => Date.now()) {
    this.storage = storage;
    this.now = now;
  }

  #sql() {
    if (!this.#ready) {
      migrateObjectSchema(this.storage, {
        table: "catalog_alarm_schema",
        migrations: MIGRATIONS,
      });
      this.#ready = true;
    }
    return this.storage.sql;
  }

  #wanted() {
    return this.#sql()
      .exec<{ job: AlarmJob; at: number; asked: number }>(
        "SELECT job, at, asked FROM catalog_alarms ORDER BY at, job",
      )
      .toArray();
  }

  /** Run `job` at `at` (ms), in place of any time it asked for before. */
  async want(job: AlarmJob, at: number) {
    this.#sql().exec(
      `INSERT INTO catalog_alarms (job, at) VALUES (?, ?)
      ON CONFLICT (job) DO UPDATE SET at = excluded.at, asked = asked + 1`,
      job,
      Math.ceil(at),
    );
    await this.#set();
  }

  async #set() {
    const first = this.#wanted()[0];
    if (first) await this.storage.setAlarm(first.at);
  }

  /**
   * From the object's alarm: run every job that is due, then set the alarm
   * for the rest. A job's time is dropped only after it ran, so an alarm the
   * runtime repeats runs it again; a new time it asked for while running
   * stays. One that throws is reported and tried again after ALARM_RETRY_MS,
   * and never keeps the others from running. An alarm with nothing stored was
   * set by a build from before this clock, when the search backfill was the
   * only job.
   */
  async ring(
    run: (job: AlarmJob) => Promise<void>,
    onError: (error: unknown, job: AlarmJob) => void = () => {},
  ) {
    const wanted = this.#wanted();
    const first = wanted[0];
    if (!first) return await run("search");
    // The alarm rang for the earliest job, whatever this clock says.
    const now = Math.max(this.now(), first.at);
    for (const { job, at, asked } of wanted) {
      if (at > now) continue;
      try {
        await run(job);
        this.#sql().exec("DELETE FROM catalog_alarms WHERE job = ? AND asked = ?", job, asked);
      } catch (error) {
        onError(error, job);
        this.#sql().exec(
          "UPDATE catalog_alarms SET at = ? WHERE job = ? AND asked = ?",
          now + ALARM_RETRY_MS,
          job,
          asked,
        );
      }
    }
    await this.#set();
  }
}
