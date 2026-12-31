/**
 * MCP Events for one account, in that account's Catalog: `events/poll`,
 * `events/subscribe`, `events/unsubscribe`, and the webhook messages between
 * them. mcp.ts speaks the protocol, mcp-event-types.ts defines the event types
 * and mcp-event-store.ts holds the state.
 *
 * How an event leaves. A Page host tells the Catalog of a comment or a content
 * change (the comment inbox push, the content activity report). In the same
 * synchronous step the Catalog turns it into one stored message per matching
 * subscription (publish) and arms its alarm. Only the alarm sends (deliver),
 * so a message has one path whether it goes out at once, is retried, or
 * outlives the object that queued it.
 *
 * What a webhook may say. A message is sent with no caller, so nobody's
 * credentials confirm that the account can still open a Page it doesn't own
 * (comment-inbox-read.ts). Such an event carries IDs and links and no text or
 * title. Poll has a caller, so it confirms the Page and carries both.
 *
 * When a subscription ends. At `expiresAt`, at `events/unsubscribe`, or before
 * the next message once the OAuth grant it was made under is revoked. Any
 * other credential cannot be checked later, so its lease is short.
 */
import { pageThreadUrl, pageUrl } from "../shared/routes.ts";
import { boundedMap } from "./bounded-map.ts";
import {
  EventsRefusal,
  PAGE_UPDATED,
  decodeCursor,
  encodeCursor,
  eventId,
  optionalCount,
  parseEventArguments,
  requireEventName,
  type EventArguments,
  type EventName,
} from "./mcp-event-types.ts";
import { eventWebhooksEnabled, type EventsEnv } from "./mcp-events-gate.ts";
import {
  callbackVerified,
  clearSkipped,
  deleteSubscription,
  dueDeliveries,
  enqueue,
  eventsExist,
  expire,
  forgetComments,
  forgetPage,
  liveSubscriptions,
  migrateEvents,
  moveDelivery,
  nextDue,
  pageArrivals,
  pagePosition,
  postpone,
  readSubscription,
  recordOutcome,
  recordPageUpdate,
  rememberCallback,
  skippedBetaSubscriptions,
  watermark,
  writeSubscription,
  type Delivery,
  type EventRecord,
  type EventsStorage,
  type Subscription,
} from "./mcp-event-store.ts";
import {
  parseWebhookSubscription,
  signWebhookBody,
  webhookRefreshBefore,
  webhookSubscriptionId,
} from "./mcp-events-wire.ts";
import { publicHostname } from "./oauth-clients.ts";
import {
  commentInboxExists,
  inboxArrivals,
  inboxPosition,
  type InboxArrival,
} from "./user-comment-inbox.ts";
import { webhookDeliveryMachine } from "./webhook-delivery-machine.ts";
import { failureOf, type SendWebhook, type WebhookFailure } from "./webhook-transport.ts";

const HOUR = 60 * 60_000;
export const eventBounds = {
  /** Subscriptions one account may hold. */
  subscriptions: 50,
  /** Occurrences one poll returns, by default and at most. */
  pollDefault: 25,
  pollMax: 50,
  nextPollMs: 30_000,
  /** Occurrences a new subscription replays from its cursor. */
  replay: 200,
  /** Leases. A client that asks for no expiry gets the longest. */
  minLeaseMs: 5 * 60_000,
  grantLeaseMs: 24 * HOUR,
  otherLeaseMs: HOUR,
  /** How long a replaced signing secret keeps signing beside the new one. */
  rotationMs: 10 * 60_000,
  callbackVerifiedMs: 24 * HOUR,
  /** Callback challenges one account may cause in a minute. */
  challengesPerMinute: 10,
  /** Messages one alarm sends, and how many at once: a Worker has six
   * connections to share. */
  batch: 25,
  concurrency: 5,
  /** The wait after a grant check that gave no answer. */
  recheckMs: 30_000,
  /** How often an object with messages waiting looks whether webhooks are
   * back on. */
  offMs: HOUR,
};
const MAX_ANSWER_BYTES = 4096;

export type EventsAccess = "ok" | "denied" | "unavailable";
export type EventsHostOptions = {
  storage: EventsStorage;
  env: EventsEnv;
  /** This deployment's public origin, for links. */
  origin: () => string;
  /** Arm the object's alarm for `at` (ms). */
  arm: (at: number) => Promise<void>;
  grantActive: (grantId: string) => Promise<boolean>;
  /** Active Page IDs belonging to an owned Project, or null if not owned. */
  projectPages?: (projectId: string) => Promise<Set<string> | null>;
  send: SendWebhook;
  now?: () => number;
  onError?: (error: unknown) => void;
};
/** Who is asking, and what they can open. */
export type EventsCaller = {
  principal: string;
  grantId: string | null;
  beta: boolean;
  /** Whether the account owns an active Page that `name` can happen on. */
  owns: (pageId: string, name: EventName) => Promise<boolean>;
  /** Whether the caller can open a Page now, asked with their credentials. */
  confirm: (pageId: string) => Promise<EventsAccess>;
};
type Occurrence = {
  eventId: string;
  name: EventName;
  timestamp: string;
  data: Record<string, unknown>;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const random = (prefix: string) => `${prefix}${crypto.randomUUID().replaceAll("-", "")}`;

/** Compare without stopping at the first difference. */
function sameText(a: string, b: string): boolean {
  let different = a.length ^ b.length;
  for (let i = 0; i < b.length; i++) different |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return different === 0;
}

/** A message's `created_at` is its author's clock. An unreadable one falls
 * back to the epoch rather than failing the event. */
function isoTime(value: string): string {
  const ms = Date.parse(value);
  return new Date(Number.isFinite(ms) ? ms : 0).toISOString();
}

export class EventsHost {
  declare options: EventsHostOptions;
  declare now: () => number;
  /** When this object sent its last challenges. One object serves the
   * account, so losing the count with the object only resets a minute. */
  #challenges: number[] = [];
  /** Subscriptions whose `gap` send already failed for a given `skippedGen`,
   * so we do not resend a gap on every batch wake; refresh still reports
   * `truncated: true`, and any newer skip bumps `skippedGen`. */
  #gapFailed = new Map<string, number>();
  #exists = false;

  constructor(options: EventsHostOptions) {
    this.options = options;
    this.now = options.now ?? (() => Date.now());
  }

  get storage() {
    return this.options.storage;
  }

  /** Whether the account uses events, without creating anything. */
  get active(): boolean {
    return (this.#exists ||= eventsExist(this.storage));
  }

  #open() {
    if (!this.active) migrateEvents(this.storage);
    this.#exists = true;
  }

  #position(name: EventName): number {
    if (name === PAGE_UPDATED) return pagePosition(this.storage);
    return commentInboxExists(this.storage) ? inboxPosition(this.storage) : 0;
  }

  #comment(row: InboxArrival, withText: boolean): EventRecord {
    const title = withText ? row.title : null;
    return {
      position: row.activity_seq,
      key: JSON.stringify(["comment", row.page_id, row.thread_id, row.message_id]),
      page_id: row.page_id,
      timestamp: isoTime(row.created_at),
      data: {
        page_id: row.page_id,
        ...(title && { page_title: title }),
        thread_id: row.thread_id,
        message_id: row.message_id,
        url: pageThreadUrl(this.options.origin(), { page_id: row.page_id, title }, row.thread_id),
        status: row.status,
        message_count: row.message_count,
        author_kind: row.by_agent ? "agent" : "person",
        ...(withText && {
          author_name: (row.by_agent && row.author.agent?.name) || row.author.displayName,
          ...(row.quote && { quote: row.quote }),
          text: row.preview,
        }),
      },
    };
  }

  /** What arrived after `after` for a subscription's arguments, oldest
   * first, with whether the account owns the Page. */
  #arrivals(
    name: EventName,
    args: EventArguments,
    after: number,
    limit: number,
    projectPages: readonly string[] | null = null,
  ): { owned: boolean; event: (withText: boolean) => EventRecord }[] {
    const pageId = args.page_id ?? null;
    if (name === PAGE_UPDATED)
      return pageArrivals(this.storage, { after, pageId, pageIds: projectPages, limit }).map(
        (row) => ({
          owned: true,
          event: () => ({
            position: row.position,
            key: JSON.stringify(["page", row.page_id, row.updated_at]),
            page_id: row.page_id,
            timestamp: row.updated_at,
            data: {
              page_id: row.page_id,
              page_title: row.title,
              url: pageUrl(this.options.origin(), row),
              updated_at: row.updated_at,
            },
          }),
        }),
      );
    if (!commentInboxExists(this.storage)) return [];
    return inboxArrivals(this.storage, {
      after,
      pageId,
      pageIds: projectPages,
      people: args.from !== "anyone",
      limit,
    }).map((row) => ({
      owned: row.source === "owned",
      event: (withText) => this.#comment(row, withText),
    }));
  }

  async #projectPages(projectId: string): Promise<readonly string[] | null> {
    const pages = await this.options.projectPages?.(projectId);
    return pages ? [...pages] : null;
  }

  async #occurrence(name: EventName, event: EventRecord): Promise<Occurrence> {
    return {
      eventId: await eventId(event.key),
      name,
      timestamp: event.timestamp,
      data: event.data,
    };
  }

  /** Refuse a subscription to a Page or Project the caller can't watch.
   * Returns the owned Project's active Page IDs when filtering by project_id. */
  async #authorize(
    caller: EventsCaller,
    name: EventName,
    args: EventArguments,
  ): Promise<readonly string[] | null> {
    if (args.project_id !== undefined) {
      const pages = await this.#projectPages(args.project_id);
      if (pages === null)
        throw new EventsRefusal("forbidden", `${name} covers only Projects you own`);
      return pages;
    }
    if (args.page_id === undefined || (await caller.owns(args.page_id, name))) return null;
    if (name === PAGE_UPDATED)
      throw new EventsRefusal("forbidden", `${name} covers only Pages you own`);
    const access = await caller.confirm(args.page_id);
    if (access === "unavailable") throw Error("The Page host did not answer");
    if (access !== "ok") throw new EventsRefusal("forbidden", "You can't open this Page");
    return null;
  }

  /**
   * `events/poll`. A null cursor answers with the position now and no
   * events. A Page that did not answer its access check stops the batch
   * before it, so the cursor never passes an event the caller may be owed.
   */
  async poll(caller: EventsCaller, params: unknown) {
    const input = isRecord(params) ? params : {};
    const name = requireEventName(this.options.env, input.name);
    const args = parseEventArguments(name, input.arguments);
    const cursor = decodeCursor(input.cursor);
    const maxAgeMs = optionalCount(input.maxAgeMs, "maxAgeMs");
    const limit = Math.min(
      optionalCount(input.maxEvents, "maxEvents") ?? eventBounds.pollDefault,
      eventBounds.pollMax,
    );
    this.#open();
    const projectPages = await this.#authorize(caller, name, args);
    const answer = (position: number, rest: object = {}) => ({
      events: [] as Occurrence[],
      cursor: encodeCursor(position),
      truncated: false,
      hasMore: false,
      nextPollMs: eventBounds.nextPollMs,
      ...rest,
    });
    const position = this.#position(name);
    if (cursor === null) return answer(position);
    // A position this account never reached: its storage started over.
    if (cursor > position) return answer(position, { truncated: true });
    const rows = this.#arrivals(name, args, cursor, limit + 1, projectPages);
    const batch = rows.slice(0, limit).map((row) => ({ ...row, ...row.event(true) }));
    const pages = [...new Set(batch.map((row) => row.page_id))];
    const access = new Map(
      await boundedMap(
        pages,
        eventBounds.concurrency,
        async (pageId): Promise<[string, EventsAccess]> => [
          pageId,
          (await caller.owns(pageId, name))
            ? "ok"
            : name === PAGE_UPDATED
              ? "denied"
              : await caller.confirm(pageId),
        ],
      ),
    );
    const stop = batch.findIndex((row) => access.get(row.page_id) === "unavailable");
    const reached = stop < 0 ? batch : batch.slice(0, stop);
    const oldest = maxAgeMs === null ? null : this.now() - maxAgeMs;
    const fresh = reached.filter((row) => oldest === null || Date.parse(row.timestamp) >= oldest);
    const events = await Promise.all(
      fresh
        .filter((row) => access.get(row.page_id) === "ok")
        .map((row) => this.#occurrence(name, row)),
    );
    const more = rows.length > limit;
    const end =
      stop >= 0
        ? (batch[stop]?.position ?? 1) - 1
        : more
          ? (batch.at(-1)?.position ?? 0)
          : position;
    return answer(end, {
      events,
      truncated: fresh.length < reached.length,
      hasMore: more && stop < 0,
    });
  }

  /** `events/subscribe`: create or refresh, once the callback has answered
   * a challenge. */
  async subscribe(caller: EventsCaller, params: unknown) {
    const { env } = this.options;
    const name = requireEventName(env, isRecord(params) ? params.name : undefined);
    this.#requireWebhook(params);
    const input = this.#parse(params, "subscribe");
    const args = parseEventArguments(name, input.arguments);
    const cursor = decodeCursor(input.cursor);
    const { url, secret } = input.delivery;
    this.#requireCallback(url);
    if (!secret) throw new EventsRefusal("invalid_params", "delivery.secret is required");
    this.#open();
    const projectPages = await this.#authorize(caller, name, args);
    const id = await webhookSubscriptionId(caller.principal, input);
    expire(this.storage, this.now());
    if (
      !readSubscription(this.storage, id, this.now()) &&
      liveSubscriptions(this.storage, this.now()).length >= eventBounds.subscriptions
    )
      throw new EventsRefusal("resource_exhausted", "This account has too many subscriptions", {
        limit: "subscriptions",
        max: eventBounds.subscriptions,
      });
    if (!callbackVerified(this.storage, url, this.now())) await this.#challenge(id, url, secret);

    // From here to the end nothing awaits but the alarm, so a refresh, an
    // unsubscribe and a new event never interleave with the change.
    const now = this.now();
    const lease = caller.grantId ? eventBounds.grantLeaseMs : eventBounds.otherLeaseMs;
    const asked = typeof input.ttlMs === "number" ? input.ttlMs : lease;
    const refreshBefore = webhookRefreshBefore(Math.max(asked, eventBounds.minLeaseMs), {
      now,
      defaultTtlMs: lease,
      maxTtlMs: lease,
    });
    const held = readSubscription(this.storage, id, now);
    const position = this.#position(name);
    const rotated = held !== null && held.secret !== secret;
    const lost = cursor !== null && cursor > position;
    const subscription: Subscription = {
      id,
      name,
      arguments: args,
      url,
      secret,
      previousSecret: rotated ? held.secret : (held?.previousSecret ?? null),
      previousSecretUntil: rotated
        ? now + eventBounds.rotationMs
        : (held?.previousSecretUntil ?? 0),
      beta: caller.beta,
      grantId: caller.grantId,
      createdAt: held?.createdAt ?? now,
      expiresAt: Date.parse(refreshBefore),
      // A live subscription keeps its place whatever cursor the client sends.
      position: held?.position ?? (cursor === null || lost ? position : cursor),
      skipped: false,
      skippedGen: 0,
      lastDeliveryAt: held?.lastDeliveryAt ?? null,
      lastError: held?.lastError ?? null,
      failedSince: held?.failedSince ?? null,
    };
    writeSubscription(this.storage, subscription);
    this.#gapFailed.delete(id);
    const oldest = !held && input.maxAgeMs !== undefined ? now - input.maxAgeMs : null;
    this.#publishTo(subscription, oldest, projectPages);
    const stored = readSubscription(this.storage, id, now) ?? subscription;
    const result = {
      id,
      refreshBefore,
      cursor: encodeCursor(watermark(this.storage.sql, stored)),
      truncated: Boolean(held?.skipped) || stored.skipped || (!held && lost),
      ...(held &&
        caller.beta && {
          deliveryStatus: {
            active: true,
            lastDeliveryAt:
              held.lastDeliveryAt === null ? null : new Date(held.lastDeliveryAt).toISOString(),
            lastError: held.lastError,
            ...(held.failedSince !== null && {
              failedSince: new Date(held.failedSince).toISOString(),
            }),
          },
        }),
    };
    // The answer tells the client of the gap, so the next one is a new gap.
    if (stored.skipped)
      writeSubscription(this.storage, { ...stored, skipped: false, skippedGen: 0 });
    await this.#arm();
    return result;
  }

  /** `events/unsubscribe`. Ending one that is gone succeeds for a draft
   * client, and is `not_found` for a beta one, as each spec asks. */
  async unsubscribe(caller: EventsCaller, params: unknown) {
    const input = this.#parse(params, "unsubscribe");
    const id = await webhookSubscriptionId(caller.principal, input);
    const ended = this.active && deleteSubscription(this.storage, id);
    this.#gapFailed.delete(id);
    if (!ended && caller.beta)
      throw new EventsRefusal("not_found", "No such subscription", { kind: "subscription" });
    return {};
  }

  #requireWebhook(params: unknown) {
    const delivery = isRecord(params) && isRecord(params.delivery) ? params.delivery : null;
    if (delivery?.mode === "webhook" && eventWebhooksEnabled(this.options.env)) return;
    if (typeof delivery?.mode !== "string")
      throw new EventsRefusal("invalid_params", "delivery.mode must be webhook");
    throw new EventsRefusal("unsupported", "This delivery mode is not offered here", {
      feature: "deliveryMode",
      value: delivery.mode.slice(0, 32),
    });
  }

  #parse(params: unknown, method: "subscribe" | "unsubscribe") {
    try {
      return parseWebhookSubscription(params, method);
    } catch {
      throw new EventsRefusal(
        "invalid_params",
        method === "subscribe"
          ? "Send name, arguments, and delivery with mode webhook, an https url and a whsec_ secret of 24 to 64 bytes"
          : "Send the name, arguments and delivery.url of the subscription",
      );
    }
  }

  /** A callback must be a public name on the default port, and not Pages. */
  #requireCallback(callback: string) {
    const url = new URL(callback);
    if (
      url.port ||
      !publicHostname(url.hostname) ||
      url.hostname === new URL(this.options.origin()).hostname
    )
      throw new EventsRefusal(
        "invalid_params",
        "delivery.url must name a public host on the default port",
      );
  }

  /** Prove the endpoint wants deliveries before it gets any. */
  async #challenge(subscriptionId: string, url: string, secret: string) {
    const now = this.now();
    this.#challenges = this.#challenges.filter((at) => at > now - 60_000);
    if (this.#challenges.length >= eventBounds.challengesPerMinute)
      throw new EventsRefusal("resource_exhausted", "Too many callback checks. Try again soon.", {
        limit: "verification",
        retryAfterMs: Math.max(1, (this.#challenges[0] ?? now) + 60_000 - now),
      });
    this.#challenges.push(now);
    const challenge = random("");
    const message = await signWebhookBody({
      subscriptionId,
      messageId: random("msg_verification_"),
      body: JSON.stringify({ type: "verification", challenge }),
      secret,
      signedAt: now,
    });
    const answer = await this.options.send(url, message, { readBytes: MAX_ANSWER_BYTES });
    let reason: WebhookFailure | null = null;
    if ("failure" in answer) reason = answer.failure;
    else if (answer.status < 200 || answer.status > 299) reason = failureOf(answer.status);
    else {
      let echoed: unknown;
      try {
        echoed = JSON.parse(answer.text ?? "");
      } catch {
        // Not JSON: no echo.
      }
      const sent = isRecord(echoed) && typeof echoed.challenge === "string" ? echoed.challenge : "";
      if (!sameText(sent, challenge)) reason = "challenge_failed";
    }
    if (reason)
      throw new EventsRefusal("callback_endpoint", "The callback did not pass its check", {
        reason,
      });
    rememberCallback(this.storage, url, this.now() + eventBounds.callbackVerifiedMs);
  }

  /** Queue what arrived since a subscription's position. `oldest` (ms) drops
   * a new subscription's replay of anything before it. */
  #publishTo(
    subscription: Subscription,
    oldest: number | null = null,
    projectPages: readonly string[] | null = null,
  ) {
    const rows = this.#arrivals(
      subscription.name,
      subscription.arguments,
      subscription.position,
      eventBounds.replay + 1,
      projectPages,
    );
    const over = rows.length > eventBounds.replay;
    const events = rows.slice(0, eventBounds.replay).map((row) => row.event(row.owned));
    const kept = events.filter((event) => oldest === null || Date.parse(event.timestamp) >= oldest);
    enqueue(this.storage, {
      subscriptionId: subscription.id,
      events: kept,
      position: this.#position(subscription.name),
      skipped: over || kept.length < events.length,
      now: this.now(),
      messageId: () => random("msg_"),
    });
    return kept.length;
  }

  /** Queue what is new for every subscription to `name`, and arm the alarm.
   * Never throws: what caused the event has already been stored, and the
   * positions say what the next publish still owes. */
  async publish(name: EventName): Promise<void> {
    try {
      if (!this.active || !eventWebhooksEnabled(this.options.env)) return;
      // Resolve every referenced Project before mutating subscriptions so the
      // enqueue/delete pass runs synchronously over fresh snapshots with no
      // interleaving `await`s.
      const projects = new Map<string, readonly string[] | null>();
      let subscriptions: Subscription[] = [];
      let awaited = false;
      for (let pass = 0; pass < 3; pass++) {
        subscriptions = liveSubscriptions(this.storage, this.now(), name);
        awaited = false;
        const missing = [
          ...new Set(
            subscriptions.flatMap((sub) => {
              const id = sub.arguments.project_id;
              return id !== undefined && !projects.has(id) ? [id] : [];
            }),
          ),
        ];
        if (missing.length === 0) break;
        const resolved = await boundedMap(
          missing,
          eventBounds.concurrency,
          async (projectId): Promise<[string, readonly string[] | null]> => [
            projectId,
            await this.#projectPages(projectId),
          ],
        );
        for (const [projectId, pages] of resolved) projects.set(projectId, pages);
        awaited = true;
      }
      if (awaited) subscriptions = liveSubscriptions(this.storage, this.now(), name);

      let queued = 0;
      const terminated: Subscription[] = [];
      for (const subscription of subscriptions) {
        let projectPages: readonly string[] | null = null;
        if (subscription.arguments.project_id !== undefined) {
          const projectId = subscription.arguments.project_id;
          if (!projects.has(projectId)) continue;
          projectPages = projects.get(projectId) ?? null;
          if (projectPages === null) {
            if (deleteSubscription(this.storage, subscription.id)) {
              this.#gapFailed.delete(subscription.id);
              if (subscription.beta) terminated.push(subscription);
            }
            continue;
          }
        }
        queued += this.#publishTo(subscription, null, projectPages);
      }
      const needsGap = skippedBetaSubscriptions(this.storage, this.now()).some(
        (row) => this.#gapFailed.get(row.id) !== row.skippedGen,
      );
      if (queued || needsGap) await this.#arm(needsGap ? this.now() : null);
      if (terminated.length > 0)
        await boundedMap(terminated, eventBounds.concurrency, (sub) => this.#sendTerminated(sub));
    } catch (error) {
      this.options.onError?.(error);
    }
  }

  /** The account's Page changed content (content-activity.ts). */
  async pageUpdated(page: { pageId: string; title: string; updatedAt: string }): Promise<void> {
    try {
      if (!this.active || !recordPageUpdate(this.storage, page)) return;
    } catch (error) {
      this.options.onError?.(error);
      return;
    }
    await this.publish(PAGE_UPDATED);
  }

  /** The account's inbox gave up a Page's threads, or the Page is
   * permanently `deleted`. */
  pageGone(pageId: string, { deleted }: { deleted: boolean }) {
    try {
      if (this.active) (deleted ? forgetPage : forgetComments)(this.storage, pageId);
    } catch (error) {
      this.options.onError?.(error);
    }
  }

  async #arm(soonest: number | null = null) {
    const due = nextDue(this.storage);
    const at = due === null ? soonest : soonest === null ? due : Math.min(due, soonest);
    if (at !== null) await this.options.arm(Math.max(at, this.now()));
  }

  /**
   * From the object's alarm: send what is due, then arm for what is next. A
   * grant that ended takes its subscriptions with it before anything is sent.
   */
  async deliver(): Promise<void> {
    if (!this.active) return;
    let recheckAt: number | null = null;
    try {
      expire(this.storage, this.now());
      if (eventWebhooksEnabled(this.options.env)) {
        const due = dueDeliveries(this.storage, this.now(), eventBounds.batch);
        const skippedBefore = skippedBetaSubscriptions(this.storage, this.now()).filter(
          (row) => this.#gapFailed.get(row.id) !== row.skippedGen,
        );
        const { admitted: subscriptions, recheck } = await this.#admitted([
          ...due.map((row) => row.subscriptionId),
          ...skippedBefore.map((row) => row.id),
        ]);
        if (recheck) recheckAt = this.now() + eventBounds.recheckMs;
        await boundedMap(due, eventBounds.concurrency, (delivery) => {
          const subscription = subscriptions.get(delivery.subscriptionId);
          return subscription ? this.#attempt(subscription, delivery) : undefined;
        });
        // Notify beta subscribers of any gap (queue overflow or abandoned
        // delivery) without waiting for their next refresh.
        const gapped = skippedBetaSubscriptions(this.storage, this.now()).filter(
          (row) => subscriptions.has(row.id) && this.#gapFailed.get(row.id) !== row.skippedGen,
        );
        await boundedMap(gapped, eventBounds.concurrency, (subscription) =>
          this.#sendGap(subscription),
        );
      } else {
        // Webhooks are off. Nothing is sent, and what waits is kept for as long
        // as its lease, in case they come back.
        const now = this.now();
        for (const { id } of liveSubscriptions(this.storage, now))
          postpone(this.storage, id, now, now + eventBounds.offMs);
      }
    } catch (error) {
      this.options.onError?.(error);
      await this.options.arm(this.now() + eventBounds.recheckMs);
      return;
    }
    await this.#arm(recheckAt);
  }

  /** The subscriptions among `ids` whose grant still stands, and whether any
   * grant check was inconclusive and needs a retry alarm. */
  async #admitted(
    ids: readonly string[],
  ): Promise<{ admitted: Map<string, Subscription>; recheck: boolean }> {
    const now = this.now();
    const wanted = new Set(ids);
    const subscriptions = liveSubscriptions(this.storage, now).filter(({ id }) => wanted.has(id));
    const grants = [
      ...new Set(subscriptions.flatMap(({ grantId }) => (grantId === null ? [] : [grantId]))),
    ];
    const standing = new Map(
      await boundedMap(
        grants,
        eventBounds.concurrency,
        async (grantId): Promise<[string, boolean | null]> => {
          try {
            return [grantId, await this.options.grantActive(grantId)];
          } catch (error) {
            this.options.onError?.(error);
            return [grantId, null];
          }
        },
      ),
    );
    const admitted = new Map<string, Subscription>();
    const terminated: Subscription[] = [];
    let recheck = false;
    for (const subscription of subscriptions) {
      const stands = subscription.grantId === null || standing.get(subscription.grantId);
      if (stands) admitted.set(subscription.id, subscription);
      else if (stands === null) {
        postpone(this.storage, subscription.id, now, now + eventBounds.recheckMs);
        recheck = true;
      } else if (deleteSubscription(this.storage, subscription.id)) {
        this.#gapFailed.delete(subscription.id);
        if (subscription.beta) terminated.push(subscription);
      }
    }
    if (terminated.length > 0)
      await boundedMap(terminated, eventBounds.concurrency, (sub) => this.#sendTerminated(sub));
    return { admitted, recheck };
  }

  /** Tell a beta endpoint once that its subscription ended; the draft has no
   * such message. Callers must delete the subscription synchronously first. */
  async #sendTerminated(subscription: Subscription) {
    if (!subscription.beta) return;
    await this.options.send(
      subscription.url,
      await this.#sign(
        subscription,
        random("msg_terminated_"),
        JSON.stringify({
          type: "terminated",
          error: { code: -32024, message: "Forbidden", data: { reason: "Access revoked" } },
        }),
      ),
    );
  }

  /** Tell a beta webhook subscriber that events were skipped between
   * refreshes. On a 2xx acknowledgement the gap is cleared (unless a newer
   * skip landed while the send was in flight); on failure it stays set so the
   * next refresh still reports `truncated: true`. */
  async #sendGap(subscription: Subscription) {
    const current = readSubscription(this.storage, subscription.id, this.now());
    if (!current || !current.beta || current.skippedGen === 0) return;
    const cursor = encodeCursor(watermark(this.storage.sql, current));
    const answer = await this.options.send(
      current.url,
      await this.#sign(current, random("msg_gap_"), JSON.stringify({ type: "gap", cursor })),
    );
    if (!("failure" in answer) && answer.status >= 200 && answer.status <= 299) {
      this.#gapFailed.delete(current.id);
      clearSkipped(this.storage, current.id, current.skippedGen);
      recordOutcome(this.storage, current.id, { failure: null, abandoned: false, now: this.now() });
      return;
    }
    this.#gapFailed.set(current.id, current.skippedGen);
    const failure = "failure" in answer ? answer.failure : failureOf(answer.status);
    recordOutcome(this.storage, current.id, { failure, abandoned: false, now: this.now() });
  }

  #sign(subscription: Subscription, messageId: string, body: string) {
    const signedAt = this.now();
    const { previousSecret } = subscription;
    return signWebhookBody({
      subscriptionId: subscription.id,
      messageId,
      body,
      secret: subscription.secret,
      ...(previousSecret !== null &&
        subscription.previousSecretUntil > signedAt && { previousSecret }),
      signedAt,
    });
  }

  async #attempt(subscription: Subscription, delivery: Delivery) {
    const { messageId } = delivery;
    const claimed = webhookDeliveryMachine.step(delivery.state, { type: "due", now: this.now() });
    if (claimed.rejected || !moveDelivery(this.storage, messageId, delivery.state, claimed.state))
      return;
    if (claimed.state.name !== "sending") {
      // The last attempt was lost with the object that made it.
      recordOutcome(this.storage, subscription.id, {
        failure: "timeout",
        abandoned: true,
        now: this.now(),
      });
      return;
    }
    const occurrence = await this.#occurrence(subscription.name, delivery.event);
    const body = JSON.stringify({
      ...occurrence,
      cursor: encodeCursor(watermark(this.storage.sql, subscription, delivery.event.position)),
    });
    const answer = await this.options.send(
      subscription.url,
      await this.#sign(subscription, subscription.beta ? messageId : occurrence.eventId, body),
    );
    const now = this.now();
    const settled = webhookDeliveryMachine.step(
      claimed.state,
      "failure" in answer
        ? { type: "failed", now }
        : { type: "answered", now, status: answer.status },
    );
    // Unsubscribed meanwhile: the message went with its subscription.
    if (!moveDelivery(this.storage, messageId, claimed.state, settled.state)) return;
    // A 410 is the receiver's choice about one message. It says nothing about
    // the subscription, so its status stays as it was.
    if ("status" in answer && answer.status === 410) return;
    recordOutcome(this.storage, subscription.id, {
      failure:
        settled.state.name === "accepted"
          ? null
          : "failure" in answer
            ? answer.failure
            : failureOf(answer.status),
      abandoned: settled.state.name === "abandoned",
      now,
    });
  }
}
