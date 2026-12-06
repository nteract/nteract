import assert from "node:assert/strict";
import { test } from "node:test";
import worker from "./index.ts";
import { gatewayFixture, pageId as fixturePageId, publicOrigin } from "./gateway-fixture.mjs";
import { Storage, world } from "./projects-fixture.mjs";
import { imageAssetKey } from "./image-assets.ts";
import {
  deleteExecutionRecords,
  executionRecordKey,
  hasExecution,
  listExecutions,
  readExecution,
  recordExecution,
} from "./executions.ts";
import { MEMBER_FORMATS } from "../model/document-types.ts";
import { createPageData } from "../model/page.ts";
import { newCommentsDoc } from "../model/comments-test-support.mjs";
import { MAX_EXECUTION_RECORD_BYTES } from "../shared/executions.ts";

function editable(w, pageId) {
  const page = w.page(pageId);
  let doc = page.handle.doc();
  let comments = newCommentsDoc();
  page.handle = { doc: () => doc, update: async (fn) => void (doc = fn(doc)), broadcast() {} };
  page.commentsHandle = {
    doc: () => comments,
    update: async (fn) => void (comments = fn(comments)),
    broadcast() {},
  };
  page.backend = undefined;
  page.admission = undefined;
  page.flush = () => page.ctx.storage.sync();
}

function memoryBucket() {
  const objects = new Map();
  return {
    objects,
    async head(key) {
      const entry = objects.get(key);
      return entry
        ? {
            key,
            size: entry.bytes.byteLength,
            httpMetadata: entry.httpMetadata,
            customMetadata: entry.customMetadata,
          }
        : null;
    },
    async get(key, options = {}) {
      const entry = objects.get(key);
      if (!entry) return null;
      const offset = options?.range?.offset ?? 0;
      const length = options?.range?.length ?? entry.bytes.byteLength - offset;
      const slice = entry.bytes.subarray(offset, offset + length);
      return {
        key,
        size: entry.bytes.byteLength,
        httpMetadata: entry.httpMetadata,
        customMetadata: entry.customMetadata,
        body: slice,
        arrayBuffer: async () => slice.slice().buffer,
        text: async () => new TextDecoder().decode(slice),
      };
    },
    async put(key, value, options = {}) {
      const bytes =
        typeof value === "string"
          ? new TextEncoder().encode(value)
          : value instanceof Uint8Array
            ? value.slice()
            : new Uint8Array(value);
      const entry = {
        bytes,
        httpMetadata: options.httpMetadata ?? {},
        customMetadata: options.customMetadata ?? {},
      };
      objects.set(key, entry);
      return {
        key,
        size: bytes.byteLength,
        httpMetadata: entry.httpMetadata,
        customMetadata: entry.customMetadata,
      };
    },
    async list({ prefix = "" } = {}) {
      const matched = [...objects.entries()]
        .filter(([key]) => key.startsWith(prefix))
        .map(([key, entry]) => ({ key, size: entry.bytes.byteLength }));
      return { objects: matched, truncated: false };
    },
    async delete(keys) {
      for (const key of Array.isArray(keys) ? keys : [keys]) objects.delete(key);
    },
  };
}

const RECORDER = { principal: "user:alice", displayName: "Alice", driver: "test" };
const PAGE_ID = "11111111-1111-4111-8111-111111111111";
const ASSET_A = "a".repeat(64);

test("recordExecution enforces idempotency, immutability, asset verification, size cap, and purge", async () => {
  const storage = new Storage();
  const bucket = memoryBucket();
  await bucket.put(imageAssetKey(PAGE_ID, ASSET_A), '{"ok":true}', {
    httpMetadata: { contentType: "application/json" },
  });

  const args = {
    page_id: PAGE_ID,
    nonce: "exec-nonce-001",
    execution_id: "exec-001",
    runtime: "monty-1.0",
    code: "print(42)\n42",
    inputs: { scale: 2 },
    source_revisions: { sales: "1" },
    outputs: [
      { output_type: "stream", name: "stdout", text: "42\n" },
      {
        output_type: "execute_result",
        data: {
          "text/plain": { inline: "42" },
          "application/json": { asset_id: ASSET_A, media_type: "application/json", size: 11 },
        },
        execution_count: 1,
      },
    ],
    artifacts: [{ name: "summary.json", media_type: "application/json", asset_id: ASSET_A }],
  };

  const first = await recordExecution({
    storage,
    bucket,
    pageId: PAGE_ID,
    recorder: RECORDER,
    args,
    now: "2026-12-06T00:00:01.000Z",
  });
  assert.equal(first.execution_id, "exec-001");
  assert.equal(first.status, "done");
  assert.equal(first.output_count, 2);
  assert.equal(first.artifact_count, 1);
  assert.equal(await hasExecution(storage, "exec-001"), true);

  // Exact retry with same nonce returns the original receipt without duplicating.
  const retry = await recordExecution({
    storage,
    bucket,
    pageId: PAGE_ID,
    recorder: RECORDER,
    args,
    now: "2026-12-06T00:00:05.000Z",
  });
  assert.deepEqual(retry, first);

  // Reusing nonce with different payload fails with 409 nonce_reused.
  await assert.rejects(
    () =>
      recordExecution({
        storage,
        bucket,
        pageId: PAGE_ID,
        recorder: RECORDER,
        args: { ...args, code: "print(99)" },
      }),
    (err) => err.status === 409 && err.code === "nonce_reused",
  );

  // Overwriting existing execution_id with a fresh nonce fails with 409 execution_exists.
  await assert.rejects(
    () =>
      recordExecution({
        storage,
        bucket,
        pageId: PAGE_ID,
        recorder: RECORDER,
        args: { ...args, nonce: "exec-nonce-002" },
      }),
    (err) => err.status === 409 && err.code === "execution_exists",
  );

  // Referencing a missing asset_id is refused.
  await assert.rejects(
    () =>
      recordExecution({
        storage,
        bucket,
        pageId: PAGE_ID,
        recorder: RECORDER,
        args: {
          ...args,
          nonce: "exec-nonce-003",
          execution_id: "exec-002",
          artifacts: [
            { name: "bad.json", media_type: "application/json", asset_id: "b".repeat(64) },
          ],
        },
      }),
    (err) => err.status === 400 && err.code === "asset_not_found",
  );

  // Oversized envelope is rejected with 413 execution_too_large.
  await assert.rejects(
    () =>
      recordExecution({
        storage,
        bucket,
        pageId: PAGE_ID,
        recorder: RECORDER,
        args: {
          page_id: PAGE_ID,
          nonce: "exec-nonce-big",
          runtime: "monty-1.0",
          code: "x",
          outputs: [
            {
              output_type: "stream",
              name: "stdout",
              text: { inline: "a".repeat(MAX_EXECUTION_RECORD_BYTES) },
            },
          ],
        },
      }),
    (err) => err.status === 413 && err.code === "execution_too_large",
  );

  // Read and list return stored record and newest-first summaries.
  const second = await recordExecution({
    storage,
    bucket,
    pageId: PAGE_ID,
    recorder: RECORDER,
    args: {
      page_id: PAGE_ID,
      nonce: "exec-nonce-004",
      runtime: "python-local",
      code: "1/0",
      outputs: [
        {
          output_type: "error",
          ename: "ZeroDivisionError",
          evalue: "division by zero",
          traceback: ["Traceback..."],
        },
      ],
    },
    now: "2026-12-06T00:00:02.000Z",
  });
  assert.equal(second.status, "error");

  const loaded = await readExecution({
    storage,
    bucket,
    pageId: PAGE_ID,
    executionId: "exec-001",
  });
  assert.equal(loaded.schema_version, 1);
  assert.equal(loaded.outputs[0].output_type, "stream");
  assert.deepEqual(loaded.outputs[0].text, { inline: "42\n" });

  // Uncommitted R2 object without an index entry is not served by readExecution.
  await bucket.put(executionRecordKey(PAGE_ID, "orphan-exec"), JSON.stringify(loaded), {
    httpMetadata: { contentType: "application/json" },
  });
  await assert.rejects(
    () => readExecution({ storage, bucket, pageId: PAGE_ID, executionId: "orphan-exec" }),
    (err) => err.status === 404 && err.code === "execution_not_found",
  );

  // Canonical runtimed OutputManifest (with output_id and ContentRef traceback) is accepted.
  const manifestReceipt = await recordExecution({
    storage,
    bucket,
    pageId: PAGE_ID,
    recorder: RECORDER,
    args: {
      page_id: PAGE_ID,
      nonce: "exec-nonce-manifest",
      runtime: "runtimed-python",
      code: "raise ValueError('boom')",
      outputs: [
        {
          output_id: "out-1",
          output_type: "stream",
          name: "stdout",
          text: { inline: "starting\n" },
        },
        {
          output_id: "out-2",
          output_type: "error",
          ename: "ValueError",
          evalue: "boom",
          traceback: { inline: "Traceback (most recent call last):\nValueError: boom" },
        },
      ],
    },
    now: "2026-12-06T00:00:03.000Z",
  });
  assert.equal(manifestReceipt.status, "error");
  assert.equal(manifestReceipt.output_count, 2);

  // Deeply nested inputs fail cleanly with 400 instead of overflowing the stack.
  let nested = { leaf: 1 };
  for (let i = 0; i < 40; i++) nested = { child: nested };
  await assert.rejects(
    () =>
      recordExecution({
        storage,
        bucket,
        pageId: PAGE_ID,
        recorder: RECORDER,
        args: {
          page_id: PAGE_ID,
          nonce: "exec-nonce-deep",
          runtime: "monty-1.0",
          code: "1",
          inputs: nested,
          outputs: [],
        },
      }),
    (err) => err.status === 400,
  );

  // Crash between R2 put and atomic DO commit resumes with the same execution_id and created_at.
  const flakyStorage = {
    get: (k) => storage.get(k),
    list: (opts) => storage.list(opts),
    delete: (k) => storage.delete(k),
    failNextBatch: true,
    async put(keyOrEntries, value) {
      if (typeof keyOrEntries === "object" && this.failNextBatch) {
        this.failNextBatch = false;
        throw new Error("simulated crash before atomic commit");
      }
      return storage.put(keyOrEntries, value);
    },
  };
  const crashArgs = {
    page_id: PAGE_ID,
    nonce: "exec-nonce-resume",
    runtime: "monty-1.0",
    code: "2 + 2",
    outputs: [{ output_type: "execute_result", data: { "text/plain": { inline: "4" } } }],
  };
  await assert.rejects(
    () =>
      recordExecution({
        storage: flakyStorage,
        bucket,
        pageId: PAGE_ID,
        recorder: RECORDER,
        args: crashArgs,
        now: "2026-12-06T00:00:04.000Z",
      }),
    /simulated crash/,
  );
  const resumed = await recordExecution({
    storage: flakyStorage,
    bucket,
    pageId: PAGE_ID,
    recorder: RECORDER,
    args: crashArgs,
    now: "2026-12-06T00:00:09.000Z",
  });
  assert.equal(resumed.created_at, "2026-12-06T00:00:04.000Z");
  assert.equal(await hasExecution(storage, resumed.execution_id), true);

  const listed = await listExecutions({ storage, limit: 10 });
  assert.deepEqual(
    listed.map((item) => item.execution_id),
    [resumed.execution_id, manifestReceipt.execution_id, second.execution_id, "exec-001"],
  );

  // Purge removes R2 execution keys.
  assert.ok(bucket.objects.has(executionRecordKey(PAGE_ID, "exec-001")));
  await deleteExecutionRecords(bucket, PAGE_ID);
  assert.equal(bucket.objects.has(executionRecordKey(PAGE_ID, "exec-001")), false);
  assert.equal(bucket.objects.has(executionRecordKey(PAGE_ID, second.execution_id)), false);
});

test("end-to-end execution API, ACL isolation, pinned source_revision reads, and pinned execution node", async (t) => {
  const origin = "https://pages.invalid";
  const w = await world(t);
  w.env.NOTEBOOK_CLOUD_PUBLIC_ORIGIN = origin;
  w.env.PAGES_ASSETS = memoryBucket();

  const created = await w.createPage({
    title: "Execution Demo",
    markdown: "Intro paragraph.",
  });
  assert.equal(created.status, 200, JSON.stringify(created.body));
  const pageId = created.body.page_id;
  editable(w, pageId);
  let rev = created.body.revision;

  // `reader` is a read-only credential on the owner's account; `member` has no access.

  // Write named CSV source rev 1, then update to rev 2.
  const src1 = await w.mcp("owner", "edit_page", {
    page_id: pageId,
    revision: rev,
    nonce: "set-src-rev-1",
    operations: [
      {
        op: "set_source",
        source_id: "sales",
        name: "Sales CSV",
        text: "region,amount\nwest,100\n",
        media_type: "text/csv",
        source_revision: null,
      },
    ],
  });
  assert.equal(src1.isError, false);

  const src2 = await w.mcp("owner", "edit_page", {
    page_id: pageId,
    revision: rev,
    nonce: "set-src-rev-2",
    operations: [
      {
        op: "set_source",
        source_id: "sales",
        name: "Sales CSV",
        text: "region,amount\nwest,250\n",
        media_type: "text/csv",
        source_revision: "1",
      },
    ],
  });
  assert.equal(src2.isError, false);

  // Pinned source_revision read returns rev 1 bytes/asset_id and signed download_url.
  const pinnedRead = await w.mcp("reader", "read_asset", {
    page_id: pageId,
    source_id: "sales",
    source_revision: "1",
    representation: "preview",
  });
  assert.equal(pinnedRead.isError, false);
  assert.equal(pinnedRead.body.source_revision, "1");
  assert.match(pinnedRead.body.text, /west,100/);

  const pinnedDownload = await w.mcp("reader", "read_asset", {
    page_id: pageId,
    source_id: "sales",
    source_revision: "1",
    representation: "download",
  });
  assert.equal(pinnedDownload.isError, false);
  assert.equal(pinnedDownload.body.source_revision, "1");
  assert.match(pinnedDownload.body.download_url, /download=/);

  const badRevision = await w.mcp("reader", "read_asset", {
    page_id: pageId,
    source_id: "sales",
    source_revision: "99",
    representation: "inspect",
  });
  assert.equal(badRevision.isError, true);
  assert.equal(badRevision.body.code, "unknown_source_revision");

  // Viewer cannot record an execution; unshared member cannot read or list.
  const viewerWrite = await w.mcp("reader", "record_execution", {
    page_id: pageId,
    nonce: "viewer-exec-001",
    runtime: "monty-1.0",
    code: "1+1",
    outputs: [],
  });
  assert.equal(viewerWrite.isError, true);

  // Owner records an execution referencing the pinned source revision and asset.
  const recorded = await w.mcp("owner", "record_execution", {
    page_id: pageId,
    nonce: "owner-exec-001",
    execution_id: "monty-run-1",
    runtime: "monty-1.0",
    code: "sum(row['amount'] for row in load_source('sales'))",
    source_revisions: { sales: "1" },
    outputs: [
      { output_type: "stream", name: "stdout", text: { inline: "100\n" } },
      {
        output_type: "execute_result",
        data: { "text/plain": { inline: "100" }, "application/json": { inline: 100 } },
      },
    ],
    artifacts: [
      { name: "sales-v1.csv", media_type: "text/csv", asset_id: pinnedRead.body.asset_id },
    ],
  });
  assert.equal(recorded.isError, false);
  assert.equal(recorded.body.execution_id, "monty-run-1");

  // Reader can read and list executions over MCP and HTTP GET; unshared member is refused.
  const readerRead = await w.mcp("reader", "read_execution", {
    page_id: pageId,
    execution_id: "monty-run-1",
  });
  assert.equal(readerRead.isError, false);
  assert.equal(readerRead.body.runtime, "monty-1.0");
  assert.deepEqual(readerRead.body.source_revisions, { sales: "1" });
  assert.equal(readerRead.body.outputs.length, 2);

  const readerList = await w.mcp("reader", "list_executions", { page_id: pageId, limit: 5 });
  assert.equal(readerList.isError, false);
  assert.equal(readerList.body.executions.length, 1);
  assert.equal(readerList.body.executions[0].execution_id, "monty-run-1");

  const memberRead = await w.mcp("member", "read_execution", {
    page_id: pageId,
    execution_id: "monty-run-1",
  });
  assert.equal(memberRead.isError, true);

  const memberList = await w.mcp("member", "list_executions", { page_id: pageId });
  assert.equal(memberList.isError, true);

  // Browser/authenticated GET /api/pages/:pageId/executions/:executionId works for reader, refused for member.
  const httpRead = await worker.fetch(
    new Request(`${origin}/api/pages/${pageId}/executions/monty-run-1`, {
      headers: { authorization: `Bearer ${w.auth.apiKey({ scopes: ["cloud:read"] })}` },
    }),
    w.env,
    { waitUntil() {}, passThroughOnException() {} },
  );
  assert.equal(httpRead.status, 200);
  assert.equal(httpRead.headers.get("cache-control"), "private, no-store");
  assert.equal((await httpRead.json()).execution_id, "monty-run-1");

  // Malformed percent-encoding in the execution GET path returns 400, not 500.
  const malformedRead = await worker.fetch(
    new Request(`${origin}/api/pages/${pageId}/executions/%E0`, {
      headers: { authorization: `Bearer ${w.auth.apiKey({ scopes: ["cloud:read"] })}` },
    }),
    w.env,
    { waitUntil() {}, passThroughOnException() {} },
  );
  assert.equal(malformedRead.status, 400);
  assert.equal((await malformedRead.json()).code, "invalid_execution_id");

  const httpDenied = await worker.fetch(
    new Request(`${origin}/api/pages/${pageId}/executions/monty-run-1`, {
      headers: { authorization: `Bearer ${w.auth.apiKey({ userId: "member-user" })}` },
    }),
    w.env,
    { waitUntil() {}, passThroughOnException() {} },
  );
  assert.equal(httpDenied.status, 403);

  // Inserting an unknown execution_id is refused.
  const beforePin = await w.mcp("owner", "read_page", { page_id: pageId, include_content: false });
  assert.equal(beforePin.isError, false);
  rev = beforePin.body.revision;
  const badNode = await w.mcp("owner", "edit_page", {
    page_id: pageId,
    revision: rev,
    nonce: "pin-bad-exec-001",
    operations: [
      { op: "insert_node", type: "execution", attrs: { execution_id: "does-not-exist" } },
    ],
  });
  assert.equal(badNode.isError, true);
  assert.equal(badNode.body.code, "unknown_execution");

  // Inserting the recorded execution_id succeeds and round-trips in outline + Markdown.
  const pinnedNode = await w.mcp("owner", "edit_page", {
    page_id: pageId,
    revision: rev,
    nonce: "pin-good-exec-001",
    operations: [{ op: "insert_node", type: "execution", attrs: { execution_id: "monty-run-1" } }],
  });
  assert.equal(pinnedNode.isError, false);
  rev = pinnedNode.body.revision;

  const pageRead = await w.mcp("reader", "read_page", { page_id: pageId, comments: "none" });
  assert.equal(pageRead.isError, false);
  const allMarkdown = pageRead.body.blocks.map((block) => block.markdown).join("\n");
  assert.match(allMarkdown, /\\\[Execution: monty-run-1\\\]/);

  const outlineRead = await w.mcp("reader", "read_page", {
    page_id: pageId,
    include_content: false,
    comments: "none",
  });
  assert.equal(outlineRead.isError, false);
  const execNode = outlineRead.body.outline.entries.find((n) => n.type === "execution");
  assert.ok(execNode, "execution node should appear in outline");
  assert.deepEqual(execNode.attrs, { execution_id: "monty-run-1" });

  // /llms/executions.txt is served and linked from /llms.txt.
  const guide = await worker.fetch(
    new Request("https://pages.invalid/llms/executions.txt"),
    w.env,
    { waitUntil() {}, passThroughOnException() {} },
  );
  assert.equal(guide.status, 200);
  assert.match(await guide.text(), /record_execution/);
});

test("same-origin browser cookie GET without Origin reads execution; cross-site cookie GET is refused", async (t) => {
  const fixture = await gatewayFixture(t);
  const bucket = memoryBucket();
  fixture.env.PAGES_ASSETS = bucket;
  fixture.page.env.PAGES_ASSETS = bucket;
  fixture.page.ctx = { storage: new Storage() };
  fixture.page.plain = undefined;
  const pageDoc = createPageData({ title: "Cookie" });
  fixture.page.handle = { doc: () => pageDoc };
  fixture.page.metadata = {
    ...fixture.page.metadata,
    pageId: fixturePageId,
    state: "active",
    documentFormats: MEMBER_FORMATS,
  };
  await recordExecution({
    storage: fixture.page.ctx.storage,
    bucket,
    pageId: fixturePageId,
    recorder: RECORDER,
    args: {
      page_id: fixturePageId,
      nonce: "cookie-exec-001",
      execution_id: "cookie-run-1",
      runtime: "monty-1.0",
      code: "1 + 1",
      outputs: [{ output_type: "execute_result", data: { "text/plain": { inline: "2" } } }],
    },
  });

  const sameOrigin = await worker.fetch(
    new Request(`${publicOrigin}/api/pages/${fixturePageId}/executions/cookie-run-1`, {
      headers: { cookie: fixture.cookie, "sec-fetch-site": "same-origin" },
    }),
    fixture.env,
    { waitUntil() {}, passThroughOnException() {} },
  );
  assert.equal(sameOrigin.status, 200, await sameOrigin.clone().text());
  assert.equal(sameOrigin.headers.get("cache-control"), "private, no-store");
  assert.equal((await sameOrigin.json()).execution_id, "cookie-run-1");

  const crossSite = await worker.fetch(
    new Request(`${publicOrigin}/api/pages/${fixturePageId}/executions/cookie-run-1`, {
      headers: { cookie: fixture.cookie, "sec-fetch-site": "cross-site" },
    }),
    fixture.env,
    { waitUntil() {}, passThroughOnException() {} },
  );
  assert.equal(crossSite.status, 403);
});
