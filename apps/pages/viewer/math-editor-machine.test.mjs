import test from "node:test";
import assert from "node:assert/strict";
import {
  decideMathCommit,
  initialMathEditor,
  transitionMathEditor,
} from "./math-editor-machine.ts";

test("open, edit, and commit an inline equation", () => {
  const opened = transitionMathEditor(initialMathEditor, {
    type: "open",
    session: 1,
    pos: 12,
    tex: "x^2",
  });
  assert.equal(opened.name, "editing");
  assert.equal(opened.pos, 12);
  assert.equal(opened.draft, "x^2");
  assert.equal(opened.entrySide, "end");

  // Reopening the exact same editing state is a no-op.
  assert.equal(
    transitionMathEditor(opened, {
      type: "open",
      session: 2,
      pos: 12,
      tex: "x^2",
    }),
    opened,
  );

  // Unchanged draft closes cleanly without committing.
  assert.deepEqual(decideMathCommit(opened), { action: "close" });

  const edited = transitionMathEditor(opened, { type: "input", draft: "x^3" });
  assert.equal(edited.name, "editing");
  assert.equal(edited.draft, "x^3");
  assert.deepEqual(decideMathCommit(edited), {
    action: "commit",
    pos: 12,
    tex: "x^3",
  });
});

test("entrySide is preserved for future caret handoff", () => {
  const opened = transitionMathEditor(initialMathEditor, {
    type: "open",
    session: 1,
    pos: 4,
    tex: "\\pi",
    entrySide: "start",
  });
  assert.equal(opened.name, "editing");
  assert.equal(opened.entrySide, "start");
});

test("empty draft reverts on blur and fails validation on explicit commit", () => {
  const opened = transitionMathEditor(initialMathEditor, {
    type: "open",
    session: 1,
    pos: 8,
    tex: "a+b",
  });
  const cleared = transitionMathEditor(opened, { type: "input", draft: "   " });

  assert.deepEqual(decideMathCommit(cleared, { allowEmptyRevert: true }), { action: "close" });
  const explicit = decideMathCommit(cleared, { allowEmptyRevert: false });
  assert.equal(explicit.action, "invalid");
  assert.match(explicit.message, /inline equation/);
});

test("multiline draft is rejected for inline equations", () => {
  const inline = transitionMathEditor(
    transitionMathEditor(initialMathEditor, {
      type: "open",
      session: 1,
      pos: 5,
      tex: "a",
    }),
    { type: "input", draft: "a\nb" },
  );
  assert.equal(decideMathCommit(inline).action, "invalid");
});

test("unrelated doc changes remap pos without losing draft or flipping to conflict", () => {
  const edited = transitionMathEditor(
    transitionMathEditor(initialMathEditor, {
      type: "open",
      session: 1,
      pos: 10,
      tex: "x^2",
    }),
    { type: "input", draft: "x^3" },
  );
  const shifted = transitionMathEditor(edited, {
    type: "docChanged",
    nextPos: 17,
    currentTex: "x^2",
  });
  assert.equal(shifted.name, "editing");
  assert.equal(shifted.pos, 17);
  assert.equal(shifted.draft, "x^3");

  // Same position and same tex returns referentially equal state.
  assert.equal(
    transitionMathEditor(shifted, { type: "docChanged", nextPos: 17, currentTex: "x^2" }),
    shifted,
  );
});

test("remote edit to an untouched equation adopts the new source", () => {
  const opened = transitionMathEditor(initialMathEditor, {
    type: "open",
    session: 1,
    pos: 10,
    tex: "x^2",
  });
  const adopted = transitionMathEditor(opened, {
    type: "docChanged",
    nextPos: 11,
    currentTex: "y^2",
  });
  assert.equal(adopted.name, "editing");
  assert.equal(adopted.pos, 11);
  assert.equal(adopted.originalTex, "y^2");
  assert.equal(adopted.draft, "y^2");
});

test("remote edit to a dirty equation enters conflict and supports explicit overwrite", () => {
  const edited = transitionMathEditor(
    transitionMathEditor(initialMathEditor, {
      type: "open",
      session: 1,
      pos: 10,
      tex: "x^2",
    }),
    { type: "input", draft: "x^3" },
  );
  const conflicted = transitionMathEditor(edited, {
    type: "docChanged",
    nextPos: 10,
    currentTex: "x^4",
  });
  assert.equal(conflicted.name, "conflict");
  assert.equal(conflicted.pos, 10);
  assert.equal(conflicted.remoteTex, "x^4");
  assert.equal(conflicted.draft, "x^3");

  // Normal commit refuses to silently overwrite peer's edit.
  assert.deepEqual(decideMathCommit(conflicted), { action: "conflict" });

  // Explicit overwrite commits cleanly at the mapped pos.
  assert.deepEqual(decideMathCommit(conflicted, { forceOverwrite: true }), {
    action: "commit",
    pos: 10,
    tex: "x^3",
  });
});

test("remote deletion closes untouched editor and flags conflict with null pos when dirty", () => {
  const untouched = transitionMathEditor(initialMathEditor, {
    type: "open",
    session: 1,
    pos: 10,
    tex: "x^2",
  });
  assert.deepEqual(
    transitionMathEditor(untouched, { type: "docChanged", nextPos: null, currentTex: null }),
    initialMathEditor,
  );

  const dirty = transitionMathEditor(untouched, { type: "input", draft: "x^5" });
  const deleted = transitionMathEditor(dirty, {
    type: "docChanged",
    nextPos: null,
    currentTex: null,
  });
  assert.equal(deleted.name, "conflict");
  assert.equal(deleted.pos, null);
  assert.equal(deleted.remoteTex, null);
  assert.equal(deleted.draft, "x^5");
  assert.deepEqual(decideMathCommit(deleted, { forceOverwrite: true }), { action: "conflict" });
});

test("readOnly true closes active editing state", () => {
  const opened = transitionMathEditor(initialMathEditor, {
    type: "open",
    session: 1,
    pos: 10,
    tex: "x^2",
  });
  assert.equal(transitionMathEditor(opened, { type: "readOnly", readOnly: false }), opened);
  assert.deepEqual(
    transitionMathEditor(opened, { type: "readOnly", readOnly: true }),
    initialMathEditor,
  );
});

test("implicit commit rejects a syntax error when dirty, but closes if unchanged", () => {
  const opened = transitionMathEditor(initialMathEditor, {
    type: "open",
    session: 1,
    pos: 10,
    tex: "\\frac{1}{2}",
  });
  const broken = transitionMathEditor(opened, { type: "input", draft: "\\frac{" });
  assert.deepEqual(
    decideMathCommit(broken, {
      allowEmptyRevert: true,
      syntaxError: "Expected '}', got 'EOF'",
      rejectSyntaxError: true,
    }),
    { action: "invalid", message: "Expected '}', got 'EOF'" },
  );

  // Explicit commit without rejectSyntaxError still allows saving.
  assert.deepEqual(
    decideMathCommit(broken, {
      allowEmptyRevert: false,
      syntaxError: "Expected '}', got 'EOF'",
      rejectSyntaxError: false,
    }),
    { action: "commit", pos: 10, tex: "\\frac{" },
  );

  // Opening an already-broken equation and clicking away without edits closes cleanly.
  const preBroken = transitionMathEditor(initialMathEditor, {
    type: "open",
    session: 2,
    pos: 10,
    tex: "\\frac{",
  });
  assert.deepEqual(
    decideMathCommit(preBroken, {
      allowEmptyRevert: true,
      syntaxError: "Expected '}', got 'EOF'",
      rejectSyntaxError: true,
    }),
    { action: "close" },
  );
});
