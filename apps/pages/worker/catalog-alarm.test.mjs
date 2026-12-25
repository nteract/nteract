import assert from "node:assert/strict";
import { test } from "node:test";
import { sqliteObject } from "../test/sqlite-object.mjs";
import { ALARM_RETRY_MS, CatalogAlarm } from "./catalog-alarm.ts";

function clock(t) {
  const storage = sqliteObject(t);
  const w = { at: null, now: 1_000, ran: [], errors: [] };
  storage.setAlarm = async (at) => void (w.at = at);
  w.make = () => new CatalogAlarm(storage, () => w.now);
  w.alarm = w.make();
  w.ring = (work = async () => {}) => {
    w.at = null;
    return w.alarm.ring(
      async (job) => {
        w.ran.push(job);
        await work(job);
      },
      (_, job) => w.errors.push(job),
    );
  };
  return w;
}

test("the alarm sits at the earliest job, and a later one keeps its turn", async (t) => {
  const w = clock(t);
  await w.alarm.want("search", 9_000);
  await w.alarm.want("events", 2_000);
  assert.equal(w.at, 2_000);
  w.now = 2_000;
  // The object was evicted in between: the search job's time is stored.
  w.alarm = w.make();
  await w.ring();
  assert.deepEqual([w.ran, w.at], [["events"], 9_000]);
  w.now = 9_000;
  await w.ring();
  assert.deepEqual([w.ran, w.at], [["events", "search"], null]);
});

test("a job that asks again while it runs is not dropped, even for the same moment", async (t) => {
  const w = clock(t);
  await w.alarm.want("events", 1_000);
  await w.ring(() => w.alarm.want("events", 1_000));
  assert.equal(w.at, 1_000);
  await w.ring();
  assert.equal(w.at, null);
});

test("a job that throws runs again later, and the other one still runs", async (t) => {
  const w = clock(t);
  await w.alarm.want("events", 1_000);
  await w.alarm.want("search", 1_000);
  await w.ring((job) => (job === "events" ? Promise.reject(Error("lost")) : undefined));
  assert.deepEqual(w.errors, ["events"]);
  assert.deepEqual([w.ran, w.at], [["events", "search"], 1_000 + ALARM_RETRY_MS]);
  await w.ring();
  assert.deepEqual([w.ran.at(-1), w.at], ["events", null]);
});

test("an alarm set before the clock existed runs the search backfill", async (t) => {
  const w = clock(t);
  await w.ring();
  assert.deepEqual(w.ran, ["search"]);
});
