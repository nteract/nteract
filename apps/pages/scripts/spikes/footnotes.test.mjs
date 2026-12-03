// Run from apps/pages: pnpm exec tsx --tsconfig tsconfig.runtime.json --test scripts/spikes/footnotes.test.mjs
// Storage experiment. Uses native Automerge markers and the existing Pages section
// reader and delete operation. The production Wordgard schema doesn't know these markers.
import assert from "node:assert/strict";
import test from "node:test";
import * as A from "@automerge/automerge";
import { applyPageOperation, createPageData, initializePage } from "../../model/page.ts";
import { projectReadContent } from "../../model/read-content.ts";
import { comment, newCommentsDoc } from "../../model/comments-test-support.mjs";
import { projectComments } from "../../model/comments.ts";

const path = ["blocks", "main", "richText"];
const firstAside = "see timing";
const lastAside = "see runs";

function page(layout) {
  const pageId = crypto.randomUUID();
  return A.change(A.from(createPageData({ pageId, title: "Measurements" })), (draft) => {
    const markdown =
      "# Timing\n\nFast ([see timing](https://example.org/timing)).\n\n# Runs\n\nRepeated (see runs).";
    initializePage(draft, markdown + (layout === "notes-heading" ? "\n\n# Notes" : ""), "main");
    if (layout === "keyed") draft.footnotes = {};
  });
}

function marker(type, id, isEmbed) {
  return {
    type: new A.ImmutableString(type),
    attrs: { note_id: new A.ImmutableString(id) },
    parents: [],
    isEmbed,
  };
}

// Deliberately scoped to a single, unambiguous parenthetical in a paragraph.
// Copy marks clipped to its contents before splicing away the delimiters.
function extract(doc, aside, layout, id = crypto.randomUUID()) {
  const text = doc.blocks.main.richText;
  const start = text.indexOf("(" + aside + ")");
  assert.ok(start >= 0);
  const marks = A.marks(doc, path);
  const next = A.change(A.clone(doc), (draft) => {
    A.splice(draft, path, start, aside.length + 2);
    A.splitBlock(draft, path, start, marker("footnote-ref", id, true));
    let bodyPath = path;
    let offset = draft.blocks.main.richText.length;
    if (layout === "keyed") {
      draft.footnotes[id] = { richText: "" };
      bodyPath = ["footnotes", id, "richText"];
      offset = 0;
    } else {
      A.splitBlock(draft, path, offset, marker("footnote-definition", id, false));
      offset++;
    }
    A.splice(draft, bodyPath, offset, 0, aside);
    for (const mark of marks) {
      const from = Math.max(0, mark.start - start - 1);
      const to = Math.min(aside.length, mark.end - start - 1);
      if (from < to)
        A.mark(
          draft,
          bodyPath,
          { start: offset + from, end: offset + to, expand: "none" },
          mark.name,
          mark.value,
        );
    }
  });
  return { doc: next, id };
}

function materialize(doc, layout) {
  const refs = [];
  const bodies = new Map();
  let definition;
  for (const span of A.spans(doc, path)) {
    if (span.type === "text") {
      if (definition) bodies.set(definition, bodies.get(definition) + span.value);
      continue;
    }
    const type = String(span.value.type);
    const id = String(span.value.attrs?.note_id);
    definition = type === "footnote-definition" ? id : undefined;
    if (definition) bodies.set(id, "");
    if (type === "footnote-ref") refs.push(id);
  }
  if (layout === "keyed") {
    for (const [id, body] of Object.entries(doc.footnotes)) bodies.set(id, body.richText);
  }
  return { refs, bodies };
}

for (const layout of ["in-flow", "notes-heading", "keyed"]) {
  test(layout + ": delete the last prose section while a peer edits its note", () => {
    const first = extract(page(layout), firstAside, layout);
    const last = extract(first.doc, lastAside, layout);
    const ids = projectReadContent(last.doc, { section: "Runs" }).blocks[0].nodes;
    const deleted = A.change(A.clone(last.doc), (draft) => {
      applyPageOperation(draft, {
        operation: "edit_page",
        arguments: {
          operations: [
            {
              op: "delete_node",
              node_id: ids[0],
              through_node_id: ids.at(-1),
            },
          ],
        },
      });
    });
    const peer = A.change(A.clone(last.doc), (draft) => {
      const bodyPath = layout === "keyed" ? ["footnotes", last.id, "richText"] : path;
      const body =
        layout === "keyed" ? draft.footnotes[last.id].richText : draft.blocks.main.richText;
      A.splice(draft, bodyPath, body.lastIndexOf(lastAside) + lastAside.length, 0, " twice");
    });
    const merged = A.merge(deleted, peer);
    const { refs, bodies } = materialize(merged, layout);
    assert.deepEqual(refs, [first.id]);
    if (layout === "in-flow") {
      // Observed failure: a surviving reference has lost its definition.
      assert.equal(bodies.size, 0);
      assert.ok(merged.blocks.main.richText.includes(" twice"));
    } else {
      assert.equal(bodies.get(first.id), firstAside);
      assert.equal(bodies.get(last.id), lastAside + " twice");
    }
  });

  test(layout + ": two offline extractions converge and retain the link", () => {
    const base = page(layout);
    const first = extract(base, firstAside, layout);
    const last = extract(base, lastAside, layout);
    const merged = A.merge(first.doc, last.doc);
    const { refs, bodies } = materialize(merged, layout);
    assert.deepEqual(refs, [first.id, last.id]);
    assert.equal(bodies.get(first.id), firstAside);
    assert.equal(bodies.get(last.id), lastAside);
    const bodyPath = layout === "keyed" ? ["footnotes", first.id, "richText"] : path;
    assert.ok(
      A.spans(merged, bodyPath).some(
        (s) => s.type === "text" && s.value === firstAside && s.marks?.link,
      ),
    );
  });
}

test("extracting an aside leaves concurrent typing at the original passage and detaches its comment", () => {
  const base = page("in-flow");
  const { comments } = comment(base, newCommentsDoc(), {
    action: "add",
    block_id: "main",
    selected_text: firstAside,
    body: "Which clock?",
  });
  const peer = A.change(A.clone(base), (draft) => {
    A.splice(draft, path, draft.blocks.main.richText.indexOf(firstAside) + 4, 0, "wall ");
  });
  const extracted = extract(base, firstAside, "in-flow");
  const merged = A.merge(extracted.doc, peer);
  assert.equal(materialize(merged, "in-flow").bodies.get(extracted.id), firstAside);
  assert.ok(merged.blocks.main.richText.split("Runs")[0].includes("wall "));
  assert.equal(projectComments(merged, comments)[0].selectionContext.status, "detached");
});

test("independently adding the first Notes heading produces two Notes sections", () => {
  const base = page("in-flow");
  function firstNote(aside) {
    const withHeading = A.change(A.clone(base), (draft) => {
      applyPageOperation(draft, {
        operation: "edit_page",
        arguments: { operations: [{ op: "insert_markdown", markdown: "# Notes" }] },
      });
    });
    return extract(withHeading, aside, "notes-heading");
  }
  const first = firstNote(firstAside);
  const last = firstNote(lastAside);
  const merged = A.merge(first.doc, last.doc);
  assert.throws(() => projectReadContent(merged, { section: "Notes" }), {
    code: "ambiguous_section",
  });
  assert.equal(materialize(merged, "notes-heading").bodies.size, 2);
});

test("lazily creating the keyed map on both replicas hides one body after merge", () => {
  const base = page("in-flow");
  function firstNote(aside) {
    const withMap = A.change(A.clone(base), (draft) => {
      draft.footnotes = {};
    });
    return extract(withMap, aside, "keyed");
  }
  const first = firstNote(firstAside);
  const last = firstNote(lastAside);
  const merged = A.merge(first.doc, last.doc);
  const { refs, bodies } = materialize(merged, "keyed");
  assert.equal(refs.length, 2);
  assert.equal(bodies.size, 1);
  assert.equal(Object.keys(A.getConflicts(merged, "footnotes")).length, 2);
});
