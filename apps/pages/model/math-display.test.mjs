import test from "node:test";
import assert from "node:assert/strict";
import katex from "katex";
import { KATEX_STRICT, prepareDisplayTex } from "./math-display.ts";

function renderMathML(tex) {
  return katex.renderToString(prepareDisplayTex(tex), {
    displayMode: true,
    output: "mathml",
    strict: KATEX_STRICT,
    throwOnError: true,
    trust: false,
  });
}

test("bare top-level \\\\ wraps in gathered and renders an mtable with multiple rows", () => {
  const src = "x = 2 \\\\\nd = 32";
  const wrapped = prepareDisplayTex(src);
  assert.equal(wrapped, `\\begin{gathered}\n${src}\n\\end{gathered}`);
  const html = renderMathML(src);
  assert.match(html, /<mtable/);
  assert.equal((html.match(/<mtr>/g) ?? []).length, 2);
});

test("top-level \\\\[6pt], \\\\*, and \\newline all render cleanly across rows", () => {
  const spaced = renderMathML("a \\\\[6pt] b");
  assert.equal((spaced.match(/<mtr>/g) ?? []).length, 2);

  const starred = prepareDisplayTex("a \\\\* b");
  assert.equal(starred, "\\begin{gathered}\na \\\\ b\n\\end{gathered}");
  const starredHtml = renderMathML("a \\\\* b");
  assert.equal((starredHtml.match(/<mtr>/g) ?? []).length, 2);
  assert.doesNotMatch(starredHtml, /∗/);

  const nlHtml = renderMathML("a \\newline b");
  assert.equal((nlHtml.match(/<mtr>/g) ?? []).length, 2);
});

test("single-line equations and existing environments stay untouched", () => {
  for (const src of [
    "x^2 + y^2 = r^2",
    "\\begin{aligned}\nx &= 2 \\\\\nd &= 32\n\\end{aligned}",
    "\\begin{gathered}\na \\\\\nb\n\\end{gathered}",
    "\\begin{cases} 1 & x > 0 \\\\ 0 & x \\le 0 \\end{cases}",
    "\\begin{pmatrix} 1 & 2 \\\\ 3 & 4 \\end{pmatrix}",
    "\\text{a \\\\ b}",
    "\\frac{a \\\\ b}{c}",
    "{a \\\\ b}",
    "\\verb|a \\\\ b|",
    "x = 1 % comment with \\\\ here",
    "\\{x\\} + \\$5",
  ]) {
    assert.equal(prepareDisplayTex(src), src, src);
  }
});

test("escaped percent does not start a comment and trailing comment cannot swallow \\end{gathered}", () => {
  const escapedPercent = "50\\% \\\\ 100\\%";
  assert.equal(
    prepareDisplayTex(escapedPercent),
    `\\begin{gathered}\n${escapedPercent}\n\\end{gathered}`,
  );
  assert.equal((renderMathML(escapedPercent).match(/<mtr>/g) ?? []).length, 2);

  const trailingComment = "a \\\\ b % trailing comment";
  const html = renderMathML(trailingComment);
  assert.equal((html.match(/<mtr>/g) ?? []).length, 2);
});

test("mixed environment plus top-level \\\\ wraps cleanly", () => {
  const src = "\\begin{pmatrix} 1 \\\\ 2 \\end{pmatrix} \\\\ x = 3";
  assert.equal(prepareDisplayTex(src), `\\begin{gathered}\n${src}\n\\end{gathered}`);
  const html = renderMathML(src);
  assert.match(html, /<mtable/);
});
