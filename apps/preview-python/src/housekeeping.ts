export interface AlarmStorage {
  getAlarm(): Promise<number | null>;
  setAlarm(scheduledTime: number): Promise<void>;
}

export interface ExpirablePool {
  expire(): Promise<void>;
}

export interface RecoverableResolver {
  expireClosedSessions?(): Promise<void>;
  recover(): Promise<void>;
}

/** Discovery traffic must not postpone the next idle-session sweep. */
export async function ensureHousekeepingAlarm(
  storage: AlarmStorage,
  now = Date.now(),
): Promise<void> {
  if ((await storage.getAlarm()) === null) await storage.setAlarm(now + 60_000);
}

/** Keep cleanup failures observable without rejecting a scheduled sweep. */
export async function runHousekeepingAlarm(
  storage: AlarmStorage,
  pool: ExpirablePool,
  now = Date.now(),
  resolver?: RecoverableResolver,
): Promise<void> {
  // Scheduling failures still propagate: there is no confirmed future sweep.
  await storage.setAlarm(now + 60_000);
  try {
    await pool.expire();
  } catch (error) {
    console.warn("[preview-python] Session cleanup failed; capacity remains reserved", error);
  }
  if (resolver) {
    try {
      await resolver.expireClosedSessions?.();
      await resolver.recover();
    } catch {
      // The resolver logs unconfirmed planner cleanup itself; a later sweep retries.
    }
  }
}
