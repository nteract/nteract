/**
 * Token fence for module-singleton viewer stores.
 *
 * Each activation, sign-out reset, or teardown advances the fence so stale
 * async completions captured under a prior lifecycle cannot write into the
 * current mount.
 */
export class ActivationFence {
  private current: symbol = Symbol("activation");

  /** Current fence token; matches `isCurrent(token)` until invalidated. */
  get token(): symbol {
    return this.current;
  }

  /** Advance the fence, invalidating prior tokens, and return the new token. */
  enter(): symbol {
    this.current = Symbol("activation");
    return this.current;
  }

  /**
   * Invalidate prior tokens. When `expected` is provided, only invalidates if
   * `expected` is still current (preventing a stale teardown from clobbering a
   * newer activation).
   */
  invalidate(expected?: symbol): void {
    if (expected === undefined || this.current === expected) {
      this.current = Symbol("activation");
    }
  }

  isCurrent(token: symbol): boolean {
    return this.current === token;
  }
}
