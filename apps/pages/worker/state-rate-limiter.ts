/**
 * Sliding-window token-bucket rate limiter for `pages.state` writes inside one
 * `PageHost` Durable Object. Charges every write attempt (including refusals)
 * before Automerge decoding or mutation runs.
 */
interface Bucket {
  tokens: number;
  lastMs: number;
}

export interface StateRateLimits {
  viewRate: number;
  viewBurst: number;
  principalRate: number;
  principalBurst: number;
  pageRate: number;
  pageBurst: number;
}

export const DEFAULT_STATE_RATE_LIMITS: Readonly<StateRateLimits> = Object.freeze({
  viewRate: 15,
  viewBurst: 30,
  principalRate: 25,
  principalBurst: 50,
  pageRate: 60,
  pageBurst: 120,
});

export class StateRateLimiter {
  readonly #limits: StateRateLimits;
  readonly #views = new Map<string, Bucket>();
  readonly #principals = new Map<string, Bucket>();
  #page: Bucket;

  constructor(limits: StateRateLimits = DEFAULT_STATE_RATE_LIMITS, now = Date.now()) {
    this.#limits = limits;
    this.#page = { tokens: limits.pageBurst, lastMs: now };
  }

  #refill(bucket: Bucket, rate: number, burst: number, now: number): void {
    const elapsed = Math.max(0, (now - bucket.lastMs) / 1000);
    bucket.tokens = Math.min(burst, bucket.tokens + elapsed * rate);
    bucket.lastMs = now;
  }

  #get(map: Map<string, Bucket>, key: string, burst: number, now: number): Bucket {
    let b = map.get(key);
    if (!b) {
      if (map.size > 256) map.clear();
      b = { tokens: burst, lastMs: now };
      map.set(key, b);
    }
    return b;
  }

  /** Milliseconds until a write by `principal` to `target` would be allowed. */
  retryAfterMs(principal: string, target: string, now = Date.now()): number {
    const { viewBurst, viewRate, principalBurst, principalRate, pageRate } = this.#limits;
    const wait = ({ tokens, lastMs }: Bucket, rate: number) =>
      ((1 - tokens) / rate) * 1000 - (now - lastMs);
    return Math.max(
      1,
      Math.ceil(
        Math.max(
          wait(this.#get(this.#views, target, viewBurst, now), viewRate),
          wait(this.#get(this.#principals, principal, principalBurst, now), principalRate),
          wait(this.#page, pageRate),
        ),
      ),
    );
  }

  /**
   * Charge one write attempt against view/channel, principal, and Page budgets.
   * Returns `null` when allowed, or the tripped scope (`"view" | "principal" | "page"`).
   */
  charge(
    principal: string,
    target: string,
    now = Date.now(),
  ): "view" | "principal" | "page" | null {
    return this.chargeFrame(principal, [target], now);
  }

  /** Charge once per sync frame: principal and Page are charged once, and each
   * distinct touched target (`view:<id>` or `"channels"`) is charged once. */
  chargeFrame(
    principal: string,
    targets: readonly string[],
    now = Date.now(),
  ): "view" | "principal" | "page" | null {
    const { viewBurst, viewRate, principalBurst, principalRate, pageBurst, pageRate } =
      this.#limits;
    const uniqueTargets = targets.length <= 1 ? targets : [...new Set(targets)];
    const viewBuckets = uniqueTargets.map((t) => this.#get(this.#views, t, viewBurst, now));
    const p = this.#get(this.#principals, principal, principalBurst, now);
    this.#refill(this.#page, pageRate, pageBurst, now);
    this.#refill(p, principalRate, principalBurst, now);
    for (const v of viewBuckets) this.#refill(v, viewRate, viewBurst, now);
    if (viewBuckets.some((v) => v.tokens < 1)) return "view";
    if (p.tokens < 1) return "principal";
    if (this.#page.tokens < 1) return "page";
    for (const v of viewBuckets) v.tokens -= 1;
    p.tokens -= 1;
    this.#page.tokens -= 1;
    return null;
  }
}
