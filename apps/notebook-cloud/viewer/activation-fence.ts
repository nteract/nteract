/**
 * Token fence for module-singleton viewer stores.
 *
 * Tracks two distinct identities:
 * - `activation`: the active mount identity returned by `enter()` and matched
 *   by `invalidate(expected)` on teardown so a stale disposer cannot clobber a
 *   newer mount.
 * - `current`: the work token checked by `isCurrent(token)`, advanced by
 *   `enter()`, mid-activation `invalidate()` (e.g. sign-out reset), and
 *   matching teardown `invalidate(expected)`.
 */
export class ActivationFence {
  private activation: symbol = Symbol("activation");
  private current: symbol = Symbol("fence");

  /** Current fence token; matches `isCurrent(token)` until invalidated. */
  get token(): symbol {
    return this.current;
  }

  /**
   * Begin a new activation, invalidating prior work tokens, and return the
   * activation handle to pass to `invalidate(handle)` on teardown.
   */
  enter(): symbol {
    this.activation = Symbol("activation");
    this.current = Symbol("fence");
    return this.activation;
  }

  /**
   * Invalidate prior work tokens. When `expected` is provided, only invalidates
   * if `expected` still matches the active mount returned by `enter()` (even if
   * a mid-activation `invalidate()` already rotated `token`).
   */
  invalidate(expected?: symbol): void {
    if (expected === undefined) {
      this.current = Symbol("fence");
      return;
    }
    if (this.activation === expected) {
      this.activation = Symbol("activation");
      this.current = Symbol("fence");
    }
  }

  isCurrent(token: symbol): boolean {
    return this.current === token;
  }
}
