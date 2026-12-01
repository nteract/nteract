import assert from "node:assert/strict";
import { test } from "node:test";
import { cbor } from "./cbor.mjs";
import {
  binaryToDocumentId,
  canonicalTreeId,
  documentIdToBinary,
  generateAutomergeUrl,
  interpretAsDocumentId,
  isValidAutomergeUrl,
  isValidDocumentId,
  parseAutomergeUrl,
  stringifyAutomergeUrl,
  treeIdForDocument,
} from "./automerge-url.mjs";

test("automerge URL and document ID helpers round-trip UUIDs, bytes, and URLs", () => {
  const url = generateAutomergeUrl();
  assert.ok(isValidAutomergeUrl(url));
  const { documentId, binaryDocumentId } = parseAutomergeUrl(url);
  assert.ok(isValidDocumentId(documentId));
  assert.equal(binaryDocumentId.byteLength, 16);
  assert.equal(binaryToDocumentId(binaryDocumentId), documentId);
  assert.deepEqual(documentIdToBinary(documentId), binaryDocumentId);
  assert.equal(interpretAsDocumentId(url), documentId);
  assert.equal(interpretAsDocumentId(documentId), documentId);
  assert.equal(interpretAsDocumentId(binaryDocumentId), documentId);
  assert.equal(stringifyAutomergeUrl(documentId), url);
  assert.equal(stringifyAutomergeUrl(binaryDocumentId), url);
  assert.equal(stringifyAutomergeUrl({ documentId }), url);

  const uuid = "33333333-3333-4333-8333-333333333333";
  const fromUuid = interpretAsDocumentId(uuid);
  assert.equal(canonicalTreeId(documentIdToBinary(fromUuid)), "33333333333343338333333333333333");
  assert.equal(treeIdForDocument(fromUuid), "33333333333343338333333333333333");
  assert.equal(treeIdForDocument(`automerge:${fromUuid}`), "33333333333343338333333333333333");
  assert.throws(() => interpretAsDocumentId("not-a-valid-id"), /Invalid AutomergeUrl/);
});

test("cbor encodes Uint8Arrays without CBOR tags and round-trips frames", () => {
  const payload = new Uint8Array([1, 2, 3, 4]);
  const encoded = cbor.encode({ t: "sync", doc: "aa".repeat(16), m: payload, r: 7 });
  const decoded = cbor.decode(encoded);
  assert.equal(decoded.t, "sync");
  assert.equal(decoded.r, 7);
  assert.deepEqual(new Uint8Array(decoded.m), payload);
});
