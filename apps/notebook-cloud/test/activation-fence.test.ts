import assert from "node:assert/strict";
import test from "node:test";
import { ActivationFence } from "../viewer/activation-fence.ts";

test("enter invalidates prior work tokens", () => {
  const fence = new ActivationFence();
  const initial = fence.token;
  assert.equal(fence.isCurrent(initial), true);

  fence.enter();
  assert.equal(fence.isCurrent(initial), false);
  assert.equal(fence.isCurrent(fence.token), true);
});

test("teardown invalidates work captured after a mid-activation reset", () => {
  const fence = new ActivationFence();
  const activation = fence.enter();
  const beforeReset = fence.token;

  // Mid-activation sign-out reset rotates the work token without replacing the mount.
  fence.invalidate();
  assert.equal(fence.isCurrent(beforeReset), false);

  // Same mount signs back in and captures a new work token.
  const afterReset = fence.token;
  assert.equal(fence.isCurrent(afterReset), true);

  // Disposing the mount with the original enter() handle invalidates post-reset work.
  fence.invalidate(activation);
  assert.equal(fence.isCurrent(afterReset), false);
});

test("stale teardown handle does not clobber a newer activation", () => {
  const fence = new ActivationFence();
  const firstActivation = fence.enter();
  const secondActivation = fence.enter();
  const activeWork = fence.token;

  // Late disposer from the first mount must not invalidate the second mount.
  fence.invalidate(firstActivation);
  assert.equal(fence.isCurrent(activeWork), true);

  // Disposer from the second mount invalidates it cleanly.
  fence.invalidate(secondActivation);
  assert.equal(fence.isCurrent(activeWork), false);
});
