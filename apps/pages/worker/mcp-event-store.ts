/**
 * One account's MCP Events state, in the SQLite storage of that account's
 * Catalog Durable Object: which Pages changed and in what order, who
 * subscribed, and which messages are still on their way. Every function is
 * synchronous and takes the object's `ctx.storage`. mcp-events.ts drives it.
 *
 * `comment.created` has no table here. The comment inbox already numbers its
 * rows by arrival (user-comment-inbox.ts), and that number is its position.
 *
 * The tables are created when the account first polls or subscribes
 * (eventsExist), so an account that never does writes nothing.
 */
import { migrateObjectSchema } from "./object-sql-schema.ts";
import type { InboxStorage, Sql } from "./user-comment-inbox.ts";
import type { WebhookFailure } from "./webhook-transport.ts";
import type { WebhookDeliveryState } from "./webhook-delivery-machine.ts";
import type { EventArguments, EventName } from "./mcp-event-types.ts";

export type EventsStorage = InboxStorage;

/** A fact to publish, before a subscription's own envelope. `key` is what
 * its eventId is derived from. */
export type EventRecord = {
  position: number;
  key: string;
  page_id: string;
  timestamp: string;
  data: Record<string, unknown>;
};
export type Subscription = {
  id: string;
  name: EventName;
  arguments: EventArguments;
  url: string;
  secret: string;
  previousSecret: string | null;
  previousSecretUntil: number;
  beta: boolean;
  grantId: string | null;
  createdAt: number;
  expiresAt: number;
  position: number;
  skipped: boolean;
  /** Monotonic skip generation (> 0 when skipped). Used to avoid clearing a
   * newer skip when an earlier `gap` envelope is acknowledged. */
  skippedGen: number;
  lastDeliveryAt: number | null;
  lastError: WebhookFailure | null;
  failedSince: number | null;
};
export type Delivery = {
  messageId: string;
  subscriptionId: string;
  event: EventRecord;
  state: Extract<WebhookDeliveryState, { name: "waiting" | "sending" }>;
};
type SubscriptionRow = {
  id: string;
  name: string;
  arguments: string;
  url: string;
  secret: string;
  previous_secret: string | null;
  previous_secret_until: number;
  beta: number;
  grant_id: string | null;
  created_at: number;
  expires_at: number;
  position: number;
  skipped: number;
  last_delivery_at: number | null;
  last_error: string | null;
  failed_since: number | null;
};
type DeliveryRow = {
  message_id: string;
  subscription_id: string;
  position: number;
  page_id: string;
  event: string;
  state: "waiting" | "sending";
  attempt: number;
  due_at: number;
};

/** The most messages one subscription holds undelivered. Past it the oldest
 * go, and the subscriber learns of the gap at its next refresh. */
export const PENDING_MAX = 500;

export const MCP_EVENT_MIGRATIONS = Object.freeze([
  Object.freeze({
    version: 1,
    name: "mcp_events",
    statements: Object.freeze([
      // Normative: the arrival counter for `page.updated`. It never
      // decreases, so a cursor a client kept stays meaningful.
      `CREATE TABLE IF NOT EXISTS mcp_event_state (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        page_position INTEGER NOT NULL
      )`,
      `INSERT OR IGNORE INTO mcp_event_state (id, page_position) VALUES (1, 0)`,
      // Normative for the order of arrival; the content time repeats the
      // Page host's (content-activity.ts). One row per Page, for its latest
      // change.
      `CREATE TABLE IF NOT EXISTS mcp_event_pages (
        page_id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        position INTEGER NOT NULL
      )`,
      `CREATE INDEX IF NOT EXISTS mcp_event_pages_position ON mcp_event_pages (position)`,
      // Normative: live webhook subscriptions. The client supplies the
      // signing secret, so a row is a credential; it goes when the
      // subscription ends or expires. `position` is the last arrival turned
      // into messages. `skipped` says messages were dropped or abandoned
      // since the client was last told.
      `CREATE TABLE IF NOT EXISTS mcp_event_subscriptions (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        arguments TEXT NOT NULL,
        url TEXT NOT NULL,
        secret TEXT NOT NULL,
        previous_secret TEXT,
        previous_secret_until INTEGER NOT NULL DEFAULT 0,
        beta INTEGER NOT NULL,
        grant_id TEXT,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        position INTEGER NOT NULL,
        skipped INTEGER NOT NULL DEFAULT 0,
        last_delivery_at INTEGER,
        last_error TEXT,
        failed_since INTEGER
      )`,
      // Normative: messages not yet accepted or abandoned, each a
      // webhook-delivery-machine.ts state.
      `CREATE TABLE IF NOT EXISTS mcp_event_deliveries (
        message_id TEXT PRIMARY KEY,
        subscription_id TEXT NOT NULL,
        position INTEGER NOT NULL,
        page_id TEXT NOT NULL,
        event TEXT NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('waiting', 'sending')),
        attempt INTEGER NOT NULL,
        due_at INTEGER NOT NULL
      )`,
      `CREATE INDEX IF NOT EXISTS mcp_event_deliveries_due ON mcp_event_deliveries (due_at)`,
      `CREATE INDEX IF NOT EXISTS mcp_event_deliveries_subscription
        ON mcp_event_deliveries (subscription_id, position)`,
      // Callback URLs that answered this account's challenge, and until when
      // that counts. Losing a row costs one more challenge.
      `CREATE TABLE IF NOT EXISTS mcp_event_callbacks (
        url TEXT PRIMARY KEY,
        verified_until INTEGER NOT NULL
      )`,
    ]),
  }),
]);

/** Whether this account ever polled or subscribed. */
export const eventsExist = (storage: EventsStorage): boolean =>
  storage.sql
    .exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'mcp_event_schema'")
    .toArray().length > 0;

export const migrateEvents = (storage: EventsStorage) =>
  migrateObjectSchema(storage, { table: "mcp_event_schema", migrations: MCP_EVENT_MIGRATIONS });

/** A Page's content changed. A time already recorded changes nothing, so a
 * repeated report is not a second event. Returns whether it was new. */
export function recordPageUpdate(
  storage: EventsStorage,
  { pageId, title, updatedAt }: { pageId: string; title: string; updatedAt: string },
): boolean {
  const { sql } = storage;
  return storage.transactionSync(() => {
    const stored = sql
      .exec<{ updated_at: string }>(
        "SELECT updated_at FROM mcp_event_pages WHERE page_id = ?",
        pageId,
      )
      .toArray()[0];
    if (stored && stored.updated_at >= updatedAt) return false;
    const { page_position } = sql
      .exec<{ page_position: number }>(
        `UPDATE mcp_event_state SET page_position = page_position + 1 WHERE id = 1
        RETURNING page_position`,
      )
      .one();
    sql.exec(
      `INSERT INTO mcp_event_pages (page_id, title, updated_at, position) VALUES (?, ?, ?, ?)
      ON CONFLICT (page_id) DO UPDATE SET title = excluded.title,
        updated_at = excluded.updated_at, position = excluded.position`,
      pageId,
      title,
      updatedAt,
      page_position,
    );
    return true;
  });
}

export const pagePosition = (storage: EventsStorage): number =>
  storage.sql
    .exec<{ page_position: number }>("SELECT page_position FROM mcp_event_state WHERE id = 1")
    .one().page_position;

/** Pages whose latest change arrived after `after`, oldest first. */
export const pageArrivals = (
  storage: EventsStorage,
  {
    after,
    pageId = null,
    pageIds = null,
    limit,
  }: {
    after: number;
    pageId?: string | null;
    pageIds?: readonly string[] | null;
    limit: number;
  },
) => {
  if (pageIds !== null && pageIds.length === 0) return [];
  if (pageIds !== null)
    return storage.sql
      .exec<{ page_id: string; title: string; updated_at: string; position: number }>(
        `SELECT page_id, title, updated_at, position FROM mcp_event_pages
        WHERE position > ? AND page_id IN (SELECT value FROM json_each(?))
        ORDER BY position LIMIT ?`,
        after,
        JSON.stringify(pageIds),
        limit,
      )
      .toArray();
  return storage.sql
    .exec<{ page_id: string; title: string; updated_at: string; position: number }>(
      `SELECT page_id, title, updated_at, position FROM mcp_event_pages
      WHERE position > ? AND (? IS NULL OR page_id = ?) ORDER BY position LIMIT ?`,
      after,
      pageId,
      pageId,
      limit,
    )
    .toArray();
};

/** The account no longer holds the Page's threads: drop their messages. */
export const forgetComments = (storage: EventsStorage, pageId: string) =>
  storage.sql.exec(
    `DELETE FROM mcp_event_deliveries WHERE page_id = ? AND subscription_id IN
      (SELECT id FROM mcp_event_subscriptions WHERE name = 'comment.created')`,
    pageId,
  );

/** The Page is permanently deleted: forget its change and drop its
 * messages. */
export function forgetPage(storage: EventsStorage, pageId: string) {
  storage.sql.exec("DELETE FROM mcp_event_pages WHERE page_id = ?", pageId);
  storage.sql.exec("DELETE FROM mcp_event_deliveries WHERE page_id = ?", pageId);
}

const subscriptionOf = (row: SubscriptionRow): Subscription => ({
  id: row.id,
  name: row.name as EventName,
  arguments: JSON.parse(row.arguments) as EventArguments,
  url: row.url,
  secret: row.secret,
  previousSecret: row.previous_secret,
  previousSecretUntil: row.previous_secret_until,
  beta: Boolean(row.beta),
  grantId: row.grant_id,
  createdAt: row.created_at,
  expiresAt: row.expires_at,
  position: row.position,
  skipped: Boolean(row.skipped),
  skippedGen: row.skipped,
  lastDeliveryAt: row.last_delivery_at,
  lastError: row.last_error as WebhookFailure | null,
  failedSince: row.failed_since,
});

export const readSubscription = (
  storage: EventsStorage,
  id: string,
  now: number,
): Subscription | null => {
  const row = storage.sql
    .exec<SubscriptionRow>(
      "SELECT * FROM mcp_event_subscriptions WHERE id = ? AND expires_at > ?",
      id,
      now,
    )
    .toArray()[0];
  return row ? subscriptionOf(row) : null;
};

export const liveSubscriptions = (
  storage: EventsStorage,
  now: number,
  name?: EventName,
): Subscription[] =>
  storage.sql
    .exec<SubscriptionRow>(
      `SELECT * FROM mcp_event_subscriptions
      WHERE expires_at > ? AND (? IS NULL OR name = ?) ORDER BY created_at, id`,
      now,
      name ?? null,
      name ?? null,
    )
    .toArray()
    .map(subscriptionOf);

/** Live beta subscriptions that owe the endpoint a `gap` control envelope. */
export const skippedBetaSubscriptions = (storage: EventsStorage, now: number): Subscription[] =>
  storage.sql
    .exec<SubscriptionRow>(
      `SELECT * FROM mcp_event_subscriptions
      WHERE expires_at > ? AND beta = 1 AND skipped > 0 ORDER BY created_at, id`,
      now,
    )
    .toArray()
    .map(subscriptionOf);

/** Clear `skipped` only when no newer skip landed since `expectedGen`. */
export const clearSkipped = (storage: EventsStorage, id: string, expectedGen: number) =>
  storage.sql.exec(
    "UPDATE mcp_event_subscriptions SET skipped = 0 WHERE id = ? AND skipped = ?",
    id,
    expectedGen,
  );

export function writeSubscription(storage: EventsStorage, subscription: Subscription) {
  storage.sql.exec(
    `INSERT OR REPLACE INTO mcp_event_subscriptions (id, name, arguments, url, secret,
      previous_secret, previous_secret_until, beta, grant_id, created_at, expires_at,
      position, skipped, last_delivery_at, last_error, failed_since)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    subscription.id,
    subscription.name,
    JSON.stringify(subscription.arguments),
    subscription.url,
    subscription.secret,
    subscription.previousSecret,
    subscription.previousSecretUntil,
    subscription.beta ? 1 : 0,
    subscription.grantId,
    subscription.createdAt,
    subscription.expiresAt,
    subscription.position,
    subscription.skipped ? Math.max(1, subscription.skippedGen) : 0,
    subscription.lastDeliveryAt,
    subscription.lastError,
    subscription.failedSince,
  );
}

/** End one subscription with its messages. Returns whether it was there. */
export function deleteSubscription(storage: EventsStorage, id: string): boolean {
  return storage.transactionSync(() => {
    storage.sql.exec("DELETE FROM mcp_event_deliveries WHERE subscription_id = ?", id);
    return (
      storage.sql
        .exec("DELETE FROM mcp_event_subscriptions WHERE id = ? RETURNING id", id)
        .toArray().length > 0
    );
  });
}

/** Delete what has expired: subscriptions with their messages and secrets,
 * replaced secrets, and callback checks. */
export function expire(storage: EventsStorage, now: number) {
  const { sql } = storage;
  storage.transactionSync(() => {
    sql.exec("DELETE FROM mcp_event_subscriptions WHERE expires_at <= ?", now);
    sql.exec(
      `DELETE FROM mcp_event_deliveries WHERE subscription_id NOT IN
        (SELECT id FROM mcp_event_subscriptions)`,
    );
    sql.exec(
      `UPDATE mcp_event_subscriptions SET previous_secret = NULL
      WHERE previous_secret IS NOT NULL AND previous_secret_until <= ?`,
      now,
    );
    sql.exec("DELETE FROM mcp_event_callbacks WHERE verified_until <= ?", now);
  });
}

/**
 * Turn `events` into messages for one subscription and move it to
 * `position`. Past PENDING_MAX the oldest messages go and the subscription is
 * marked `skipped`.
 */
export function enqueue(
  storage: EventsStorage,
  {
    subscriptionId,
    events,
    position,
    skipped,
    now,
    messageId,
  }: {
    subscriptionId: string;
    events: EventRecord[];
    position: number;
    skipped: boolean;
    now: number;
    messageId: () => string;
  },
) {
  const { sql } = storage;
  storage.transactionSync(() => {
    if (
      sql.exec("SELECT 1 FROM mcp_event_subscriptions WHERE id = ?", subscriptionId).toArray()
        .length === 0
    )
      return;
    for (const event of events)
      sql.exec(
        `INSERT INTO mcp_event_deliveries
          (message_id, subscription_id, position, page_id, event, state, attempt, due_at)
        VALUES (?, ?, ?, ?, ?, 'waiting', 0, ?)`,
        messageId(),
        subscriptionId,
        event.position,
        event.page_id,
        JSON.stringify(event),
        now,
      );
    const dropped = events.length
      ? sql
          .exec(
            `DELETE FROM mcp_event_deliveries WHERE message_id IN (
              SELECT message_id FROM mcp_event_deliveries WHERE subscription_id = ?
              ORDER BY position DESC, message_id LIMIT -1 OFFSET ?
            ) RETURNING message_id`,
            subscriptionId,
            PENDING_MAX,
          )
          .toArray().length
      : 0;
    sql.exec(
      `UPDATE mcp_event_subscriptions
      SET position = ?, skipped = CASE WHEN ? THEN skipped + 1 ELSE skipped END
      WHERE id = ?`,
      position,
      skipped || dropped ? 1 : 0,
      subscriptionId,
    );
  });
}

const deliveryOf = (row: DeliveryRow): Delivery => ({
  messageId: row.message_id,
  subscriptionId: row.subscription_id,
  event: JSON.parse(row.event) as EventRecord,
  state: { name: row.state, attempt: row.attempt, dueAt: row.due_at },
});

export const dueDeliveries = (storage: EventsStorage, now: number, limit: number): Delivery[] =>
  storage.sql
    .exec<DeliveryRow>(
      "SELECT * FROM mcp_event_deliveries WHERE due_at <= ? ORDER BY due_at, position LIMIT ?",
      now,
      limit,
    )
    .toArray()
    .map(deliveryOf);

/**
 * Store a message's next state, or delete it once it is settled. `from` is
 * the attempt the change follows: a message that moved on since, or went with
 * its subscription, is left alone. Returns whether the change was made.
 */
export function moveDelivery(
  storage: EventsStorage,
  messageId: string,
  from: Delivery["state"],
  next: WebhookDeliveryState,
): boolean {
  const { sql } = storage;
  if (next.name === "accepted" || next.name === "abandoned")
    return (
      sql
        .exec(
          `DELETE FROM mcp_event_deliveries
          WHERE message_id = ? AND state = ? AND attempt = ? RETURNING message_id`,
          messageId,
          from.name,
          from.attempt,
        )
        .toArray().length > 0
    );
  return (
    sql
      .exec(
        `UPDATE mcp_event_deliveries SET state = ?, attempt = ?, due_at = ?
        WHERE message_id = ? AND state = ? AND attempt = ? RETURNING message_id`,
        next.name,
        next.attempt,
        next.dueAt,
        messageId,
        from.name,
        from.attempt,
      )
      .toArray().length > 0
  );
}

/** Put off one subscription's due messages without counting an attempt. */
export const postpone = (storage: EventsStorage, subscriptionId: string, now: number, at: number) =>
  storage.sql.exec(
    "UPDATE mcp_event_deliveries SET due_at = ? WHERE subscription_id = ? AND due_at <= ?",
    at,
    subscriptionId,
    now,
  );

/** Record how the last attempt went, for `deliveryStatus`. */
export function recordOutcome(
  storage: EventsStorage,
  id: string,
  { failure, abandoned, now }: { failure: WebhookFailure | null; abandoned: boolean; now: number },
) {
  if (failure === null)
    storage.sql.exec(
      `UPDATE mcp_event_subscriptions
      SET last_delivery_at = ?, last_error = NULL, failed_since = NULL WHERE id = ?`,
      now,
      id,
    );
  else
    storage.sql.exec(
      `UPDATE mcp_event_subscriptions
      SET last_error = ?, skipped = CASE WHEN ? THEN skipped + 1 ELSE skipped END,
        failed_since = coalesce(failed_since, ?) WHERE id = ?`,
      failure,
      abandoned ? 1 : 0,
      now,
      id,
    );
}

/**
 * A position the client may keep: everything at or before it was accepted or
 * abandoned. `sending` is the position of the message that will carry it,
 * which counts as settled once the client has it.
 */
export function watermark(
  sql: Sql,
  subscription: Pick<Subscription, "id" | "position">,
  sending: number | null = null,
): number {
  const { oldest } = sql
    .exec<{ oldest: number | null }>(
      `SELECT min(position) AS oldest FROM mcp_event_deliveries
      WHERE subscription_id = ? AND (? IS NULL OR position < ?)`,
      subscription.id,
      sending,
      sending,
    )
    .one();
  return oldest === null ? (sending ?? subscription.position) : oldest - 1;
}

/** When the alarm is next needed: the first message due, or the first
 * subscription to expire. */
export function nextDue(storage: EventsStorage): number | null {
  const { at } = storage.sql
    .exec<{ at: number | null }>(
      `SELECT min(at) AS at FROM (
        SELECT min(due_at) AS at FROM mcp_event_deliveries
        UNION ALL SELECT min(expires_at) FROM mcp_event_subscriptions
      )`,
    )
    .one();
  return at;
}

export const callbackVerified = (storage: EventsStorage, url: string, now: number): boolean =>
  storage.sql
    .exec("SELECT 1 FROM mcp_event_callbacks WHERE url = ? AND verified_until > ?", url, now)
    .toArray().length > 0;

export const rememberCallback = (storage: EventsStorage, url: string, until: number) =>
  storage.sql.exec(
    `INSERT INTO mcp_event_callbacks (url, verified_until) VALUES (?, ?)
    ON CONFLICT (url) DO UPDATE SET verified_until = excluded.verified_until`,
    url,
    until,
  );
