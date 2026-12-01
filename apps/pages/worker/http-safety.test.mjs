import assert from "node:assert/strict";
import { test } from "node:test";
import {
  BodyTooLargeError,
  isLoopbackHost,
  readBoundedBytes,
  readBoundedText,
  safeReturnTo,
} from "./http-safety.mjs";

const ORIGIN = "https://pages.example";

function chunkedStream(chunks, { cancel, error } = {}) {
  let index = 0;
  return new ReadableStream({
    pull(controller) {
      if (index < chunks.length) {
        controller.enqueue(chunks[index++]);
        return;
      }
      if (error) {
        controller.error(error);
        return;
      }
      controller.close();
    },
    cancel,
  });
}

test("safeReturnTo keeps same-origin non-auth paths and rejects open redirects, auth loops, and control bytes", () => {
  for (const [input, expected] of [
    ["/", "/"],
    ["/pages", "/pages"],
    ["/p/abc?view=1#heading", "/p/abc?view=1#heading"],
    ["/a/../p/abc", "/p/abc"],
    ["/oidc-docs", "/oidc-docs"],
    ["/api/auth-docs", "/api/auth-docs"],
  ]) {
    assert.equal(safeReturnTo(input, ORIGIN), expected, input);
  }

  for (const rejected of [
    null,
    undefined,
    123,
    "",
    "pages",
    "https://evil.example/p/abc",
    "http://pages.example/p/abc",
    "//evil.example",
    "//evil.example/path",
    "/a/..//evil.example",
    "/\\evil.example",
    "/\t/evil.example",
    "/\n/evil.example",
    "/\r/evil.example",
    "/p/abc\tfoo",
    "/oidc",
    "/oidc?code=abc&state=def",
    "/a/../oidc",
    "/api/auth/",
    "/api/auth/login",
    "/api/auth/kilo/callback?code=abc",
  ]) {
    assert.equal(safeReturnTo(rejected, ORIGIN), "/", String(rejected));
  }
});

test("isLoopbackHost matches IPv4, IPv6, and localhost parsed hostnames only", () => {
  for (const host of ["localhost", "127.0.0.1", "[::1]"]) {
    assert.equal(isLoopbackHost(host), true, host);
  }
  for (const host of [
    "::1",
    "127.0.0.2",
    "0.0.0.0",
    "LOCALHOST",
    "localhost.evil.example",
    "pages.example",
    "",
    null,
    undefined,
  ]) {
    assert.equal(isLoopbackHost(host), false, String(host));
  }
});

test("readBoundedBytes returns empty bytes for null body and reads exact cap across chunks", async () => {
  assert.deepEqual(await readBoundedBytes(null, 8), new Uint8Array());
  assert.deepEqual(await readBoundedBytes(undefined, 8), new Uint8Array());

  const stream = chunkedStream([new Uint8Array([1, 2, 3]), new Uint8Array([4, 5])]);
  const bytes = await readBoundedBytes(stream, 5);
  assert.deepEqual(bytes, new Uint8Array([1, 2, 3, 4, 5]));
  assert.equal(stream.locked, false, "reader lock released on success");
});

test("readBoundedBytes throws BodyTooLargeError at cap+1, cancels the stream, and releases the lock", async () => {
  let cancelled = false;
  let cancelFinished = false;
  const stream = chunkedStream([new Uint8Array([1, 2, 3]), new Uint8Array([4, 5, 6])], {
    async cancel() {
      cancelled = true;
      await new Promise((resolve) => setTimeout(resolve, 10));
      cancelFinished = true;
    },
  });

  await assert.rejects(readBoundedBytes(stream, 5), (error) => {
    assert.ok(error instanceof BodyTooLargeError);
    assert.equal(error.limit, 5);
    return true;
  });
  assert.equal(cancelled, true);
  assert.equal(cancelFinished, true, "default awaitCancel waits for cancel()");
  assert.equal(stream.locked, false, "reader lock released after overflow");
});

test("readBoundedBytes with awaitCancel: false does not hang on a blocked tee branch cancel", async () => {
  let pullCount = 0;
  const source = new ReadableStream({
    pull(controller) {
      pullCount++;
      controller.enqueue(new Uint8Array(4).fill(pullCount));
    },
  });
  const [branch1, branch2] = source.tee();
  // branch2 stays unconsumed and uncancelled, so branch1.cancel() cannot settle.
  await assert.rejects(
    readBoundedBytes(branch1, 5, { awaitCancel: false }),
    (error) => error instanceof BodyTooLargeError && error.limit === 5,
  );
  assert.equal(branch1.locked, false, "tee branch lock released without awaiting cancel");

  let cancelStarted = false;
  const blocked = new ReadableStream({
    start(c) {
      c.enqueue(new Uint8Array(6));
    },
    cancel() {
      cancelStarted = true;
      return new Promise(() => {});
    },
  });
  await assert.rejects(
    readBoundedBytes(blocked, 5, { awaitCancel: false }),
    BodyTooLargeError,
  );
  assert.equal(cancelStarted, true);
  assert.equal(blocked.locked, false);

  await branch2.cancel();
});

test("readBoundedBytes aborts on signal, cancels the reader, releases lock, and cleans up listeners", async () => {
  const controller = new AbortController();
  let added = 0;
  let removed = 0;
  const origAdd = controller.signal.addEventListener.bind(controller.signal);
  const origRemove = controller.signal.removeEventListener.bind(controller.signal);
  controller.signal.addEventListener = (...args) => {
    added++;
    return origAdd(...args);
  };
  controller.signal.removeEventListener = (...args) => {
    removed++;
    return origRemove(...args);
  };

  // Normal completion removes the abort listener.
  const fast = chunkedStream([new Uint8Array([1, 2])]);
  assert.deepEqual(
    await readBoundedBytes(fast, 4, { signal: controller.signal }),
    new Uint8Array([1, 2]),
  );
  assert.equal(added, 1);
  assert.equal(removed, 1);
  assert.equal(fast.locked, false);

  // Mid-read abort cancels the stalled stream and removes the listener.
  let cancelled = false;
  const stalled = new ReadableStream({
    cancel() {
      cancelled = true;
    },
  });
  const reason = new Error("caller aborted");
  const pending = readBoundedBytes(stalled, 1024, { signal: controller.signal });
  controller.abort(reason);
  await assert.rejects(pending, (error) => error === reason);
  assert.equal(cancelled, true);
  assert.equal(stalled.locked, false);
  assert.equal(added, 2);
  assert.equal(removed, 2);

  // Already-aborted signal cancels immediately and throws the abort reason.
  let cancelledPreAborted = false;
  const preAbortedStream = new ReadableStream({
    cancel() {
      cancelledPreAborted = true;
    },
  });
  await assert.rejects(
    readBoundedBytes(preAbortedStream, 1024, { signal: controller.signal }),
    (error) => error === reason,
  );
  assert.equal(cancelledPreAborted, true);
  assert.equal(preAbortedStream.locked, false);
});

test("readBoundedBytes races a hung cancel() against signal abort when awaitCancel is true", async () => {
  const controller = new AbortController();
  let cancelling = false;
  let settled = false;
  const stream = new ReadableStream({
    start(c) {
      c.enqueue(new Uint8Array(10));
    },
    cancel() {
      cancelling = true;
      return new Promise(() => {});
    },
  });
  const pending = readBoundedBytes(stream, 4, { signal: controller.signal });
  pending.catch(() => {
    settled = true;
  });
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(cancelling, true);
  assert.equal(settled, false, "hung cancel waits until signal aborts");
  controller.abort(new Error("timeout"));
  await assert.rejects(pending, BodyTooLargeError);
  assert.equal(stream.locked, false);
});

test("readBoundedBytes rejects with mid-stream error, cancels the reader, and releases the lock", async () => {
  const boom = new Error("boom");
  const stream = chunkedStream([new Uint8Array([1, 2])], { error: boom });
  // WHATWG Streams does not invoke underlyingSource.cancel() on an already-errored
  // stream, so spy on reader.cancel() to verify the catch path still calls it.
  let cancelCalls = 0;
  const origGetReader = stream.getReader.bind(stream);
  stream.getReader = (...args) => {
    const reader = origGetReader(...args);
    const origCancel = reader.cancel.bind(reader);
    reader.cancel = (...cancelArgs) => {
      cancelCalls++;
      return origCancel(...cancelArgs);
    };
    return reader;
  };

  await assert.rejects(readBoundedBytes(stream, 16), (error) => error === boom);
  assert.equal(cancelCalls, 1, "reader.cancel() invoked on mid-stream error");
  assert.equal(stream.locked, false, "reader lock released after mid-stream error");
});

test("readBoundedBytes with awaitCancel: false aborts a pending read cleanly without unhandled rejections", async () => {
  const unhandled = [];
  const onUnhandled = (reason) => unhandled.push(reason);
  process.on("unhandledRejection", onUnhandled);
  try {
    const controller = new AbortController();
    let markReadStarted;
    const readStarted = new Promise((resolve) => {
      markReadStarted = resolve;
    });
    let cancelStarted = false;
    let rejectCancel;
    const stream = new ReadableStream({
      pull() {
        markReadStarted();
        return new Promise(() => {});
      },
      cancel() {
        cancelStarted = true;
        return new Promise((_, reject) => {
          rejectCancel = reject;
        });
      },
    });

    const reason = new Error("caller aborted");
    const pending = readBoundedBytes(stream, 1024, {
      signal: controller.signal,
      awaitCancel: false,
    });
    await readStarted;

    controller.abort(reason);
    await assert.rejects(pending, (error) => error === reason);
    assert.equal(cancelStarted, true);
    assert.equal(stream.locked, false);

    rejectCancel(new Error("late cancel failure"));
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.deepEqual(unhandled, []);
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
});

test("readBoundedText decodes split UTF-8 chunks and honors fatal: true", async () => {
  // U+1F600 (grinning face) is 4 UTF-8 bytes: F0 9F 98 80, split across two chunks.
  const emoji = chunkedStream([new Uint8Array([0xf0, 0x9f]), new Uint8Array([0x98, 0x80])]);
  assert.equal(await readBoundedText(emoji, 4, { fatal: true }), "😀");

  // Invalid UTF-8 bytes succeed with replacement under default fatal: false.
  const invalidNonFatal = chunkedStream([new Uint8Array([0xff, 0xfe])]);
  assert.equal(await readBoundedText(invalidNonFatal, 4), "\ufffd\ufffd");

  // Invalid UTF-8 bytes throw TypeError under fatal: true.
  const invalidFatal = chunkedStream([new Uint8Array([0xff, 0xfe])]);
  await assert.rejects(readBoundedText(invalidFatal, 4, { fatal: true }), TypeError);

  // Overflow still throws BodyTooLargeError before decoding.
  const tooLarge = chunkedStream([new Uint8Array([0xff, 0xfe, 0xff, 0xfe, 0xff])]);
  await assert.rejects(readBoundedText(tooLarge, 4, { fatal: true }), BodyTooLargeError);
});
