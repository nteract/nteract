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
  viewRate: 5,
  viewBurst: 10,
  principalRate: 10,
  principalBurst: 20,
  pageRate: 30,
  pageBurst: 60,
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

  #consume(bucket: Bucket, rate: number, burst: number, now: number): boolean {
    const elapsed = Math.max(0, (now - bucket.lastMs) / 1000);
    bucket.tokens = Math.min(burst, bucket.tokens + elapsed * rate);
    bucket.lastMs = now;
    if (bucket.tokens < 1) return false;
    bucket.tokens -= 1;
    return true;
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
    const v = this.#get(this.#views, target, this.#limits.viewBurst, now);
    const p = this.#get(this.#principals, principal, this.#limits.principalBurst, now);
    const vOk = this.#consume(v, this.#limits.viewRate, this.#limits.viewBurst, now);
    const pOk = this.#consume(p, this.#limits.principalRate, this.#limits.principalBurst, now);
    const pageOk = this.#consume(this.#page, this.#limits.pageRate, this.#limits.pageBurst, now);
    if (!vOk) return "view";
    if (!pOk) return "principal";
    if (!pageOk) return "page";
    return null;
  }
}
