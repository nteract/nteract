import assert from "node:assert/strict";
import { test } from "node:test";
import { PageReaderRefused, openPageReader } from "./page-reader.ts";

const P1 = "11111111-1111-4111-8111-111111111111";
const access = (role) => ({
  role,
  revision: 1,
  generation: 1,
  canRead: true,
  canWrite: role === "owner",
});
const answer = (fields = {}) => ({
  identity: { principal: "user:alice" },
  access: access("owner"),
  serverSenderId: "host",
  documentId: "doc",
  ...fields,
});
const open = (reply, { owner = true } = {}) => {
  const asked = [];
  return {
    asked,
    reader: openPageReader({
      pageId: P1,
      principal: "user:alice",
      owner,
      signal: new AbortController().signal,
      href: "http://localhost:9894/",
      connect: async (url) => {
        asked.push(url);
        return reply;
      },
    }),
  };
};
const refusedWith = (reason) => (error) =>
  error instanceof PageReaderRefused && error.reason === reason;

test("an owner reader asks the Page's connect route and opens nothing for a non-owner", async () => {
  const editor = open(answer({ access: access("editor") }));
  await assert.rejects(editor.reader, refusedWith("not_owner"));
  assert.deepEqual(editor.asked, [`/api/connect?page=${P1}&sync=automerge`]);
  await assert.rejects(
    open(answer({ identity: { principal: "user:bob" } })).reader,
    refusedWith("not_owner"),
    "a row for another account",
  );
  await assert.rejects(
    open(answer({ access: access("editor"), documentId: undefined }), { owner: false }).reader,
    refusedWith("unavailable"),
    "a reader that doesn't need the owner passes an editor on",
  );
  await assert.rejects(
    open(answer({ identity: { principal: "user:bob" } }), { owner: false }).reader,
    refusedWith("not_owner"),
    "another account is refused whatever the role",
  );
});

test("a connect answer without an identity or document is unavailable", async () => {
  await assert.rejects(open(answer({ identity: null })).reader, refusedWith("unavailable"));
  await assert.rejects(open(answer({ documentId: undefined })).reader, refusedWith("unavailable"));
  await assert.rejects(open(answer({ access: { role: "owner" } })).reader, /Invalid Page access/);
});
