import assert from "node:assert/strict";
import { test } from "node:test";
import {
  SEARCH_QUERY_MAX_LENGTH,
  SEARCH_QUERY_MAX_TERMS,
  SNIPPET_CLOSE,
  SNIPPET_OPEN,
  SearchError,
  cleanText,
  ftsQuery,
} from "./search-text.mjs";

test("ftsQuery quotes terms and makes only a trailing word a prefix", () => {
  assert.equal(ftsQuery("alpha beta"), '"alpha" "beta"*');
  assert.equal(ftsQuery("alpha beta "), '"alpha" "beta"');
  assert.equal(ftsQuery('"exact phrase" tail'), '"exact phrase" "tail"*');
  assert.equal(ftsQuery('tail "exact phrase"'), '"tail" "exact phrase"');
  assert.equal(ftsQuery("a"), '"a"');
  assert.equal(ftsQuery('say "hi'), '"say" "hi"*');
  assert.equal(ftsQuery("content_updated_at"), '"content_updated_at"*');
  assert.equal(ftsQuery("x".repeat(3) + ' "'), '"xxx"');
});

test("ftsQuery refuses a non-string or over-long query and keeps at most the term limit", () => {
  assert.throws(() => ftsQuery(7), SearchError);
  assert.throws(() => ftsQuery("a".repeat(SEARCH_QUERY_MAX_LENGTH + 1)), SearchError);
  for (const query of ["", "   ", '""', "* ( ) :"]) assert.equal(ftsQuery(query), null);
  const words = Array.from({ length: SEARCH_QUERY_MAX_TERMS + 4 }, (_, i) => `w${i}`);
  const kept = ftsQuery(words.join(" "));
  assert.equal(kept.split(" ").length, SEARCH_QUERY_MAX_TERMS);
  // A query cut at the term limit ends in no prefix.
  assert.ok(!kept.endsWith("*"));
});

test("cleanText turns control characters and snippet marks into spaces", () => {
  assert.equal(cleanText(`a${SNIPPET_OPEN}b${SNIPPET_CLOSE}c\u0000d`), "a b c d");
  assert.equal(cleanText("tab\tline\nreturn\r"), "tab\tline\nreturn\r");
  assert.equal(cleanText(null), "");
});
