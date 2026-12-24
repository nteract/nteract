// The inputs are shrinkable descriptions of editor trees, not parsed Markdown.
// Replay one property with --test-name-pattern plus PAGES_FUZZ_SEED and
// PAGES_FUZZ_PATH from fast-check's failure report; test/fuzz-parameters.mjs
// lists every PAGES_FUZZ_* setting.
import test from "node:test";
import assert from "node:assert/strict";
import fc from "fast-check";
import { Leaf, Mark } from "wordgard/doc";
import * as A from "@automerge/automerge";
import { applyPageOperation, createPageData, initializePage, orderedBlockIds } from "./page.ts";
import { projectReadContent } from "./read-content.ts";
import { textPath } from "./richtext.ts";
import { nodeAddressAt } from "./addresses.ts";
import { updateSpansConfig } from "./marks.ts";
import { stampFeatures, stampSpans } from "./schema-features.ts";
import { projectComments } from "./comments.ts";
import { comment, newCommentsDoc } from "./comments-test-support.mjs";
import { decode, encode, Paragraph, schema } from "../viewer/wordgard-model.ts";
import { PAGE_ID, pageTreeArbitrary, toWordgardTree } from "../test/random-page-tree.mjs";
import { fuzzDepth, fuzzParameters as parameters } from "../test/fuzz-parameters.mjs";
import { freeing } from "../test/free-docs.mjs";
import { commentSpansMeasure } from "./comment-text.ts";

const maxDepth = fuzzDepth;
const trees = pageTreeArbitrary({ maxDepth, textColors: true });
// JSON data carries semantic attributes, not a JavaScript object's prototype.
const snapshot = (tree) => JSON.parse(JSON.stringify(tree.toJSON()));
// Spans as stored: plain data, marks always set, and adjacent text runs with
// the same marks joined, as Automerge reads them back.
const plainSpans = (spans) =>
  JSON.parse(JSON.stringify(spans)).reduce((out, span) => {
    const last = out.at(-1);
    if (span.type !== "text") out.push(span);
    else if (
      last?.type === "text" &&
      JSON.stringify(last.marks) === JSON.stringify(span.marks ?? {})
    )
      last.value += span.value;
    else out.push({ ...span, marks: span.marks ?? {} });
    return out;
  }, []);

test("structural counterexamples shrink to plain data and replay by seed and path", () => {
  const property = fc.property(trees, () => false);
  const failed = fc.check(property, { seed: 0x5eed, numRuns: 1 });
  assert.equal(failed.failed, true);
  assert.ok(failed.numShrinks > 0);
  assert.deepEqual(failed.counterexample, [
    { kind: "doc", children: [{ kind: "paragraph", children: [] }] },
  ]);
  const replay = fc.check(property, {
    seed: failed.seed,
    path: failed.counterexamplePath,
    numRuns: 1,
  });
  assert.deepEqual(replay.counterexample, failed.counterexample);
});

function pageWith(tree) {
  let doc = A.change(A.from(createPageData({ pageId: PAGE_ID, title: "Structure" })), (draft) =>
    initializePage(draft),
  );
  const id = orderedBlockIds(doc)[0];
  const spans = encode(tree);
  doc = A.change(doc, (draft) => {
    draft.blocks[id].richText = "";
    A.updateSpans(draft, textPath(id), spans, updateSpansConfig);
    stampSpans(draft, spans);
    // A new Page's comments live in their own document (initializePage).
    stampFeatures(draft, ["comments-doc"]);
  });
  return { doc, id };
}

test("independent editor trees survive the native codec without semantic loss", () => {
  fc.assert(
    fc.property(trees, (description) => {
      const expected = toWordgardTree(description);
      const decoded = decode(encode(expected));
      assert.equal(decoded.lossy, false);
      assert.deepEqual(snapshot(decoded.doc), snapshot(expected));
    }),
    parameters,
  );
});

test("native codec preserves hostile literal syntax and Unicode in editor trees", () => {
  fc.assert(
    fc.property(pageTreeArbitrary({ hostile: true, maxDepth }), (description) => {
      const expected = toWordgardTree(description);
      const decoded = decode(encode(expected));
      assert.equal(decoded.lossy, false);
      assert.deepEqual(snapshot(decoded.doc), snapshot(expected));
    }),
    parameters,
  );
});

test("independent editor trees survive Automerge storage and have distinct outline ids", () => {
  fc.assert(
    fc.property(trees, (description) =>
      freeing((keep) => {
        const expected = toWordgardTree(description);
        const { doc, id } = pageWith(expected);
        keep(doc);
        const decoded = decode(A.spans(doc, textPath(id)));
        assert.equal(decoded.lossy, false);
        assert.deepEqual(snapshot(decoded.doc), snapshot(expected));
        const read = projectReadContent(doc, {});
        assert.equal(read.outline.length, expected.content.length);
        // Every written node has its own marker, so its own id.
        const ids = read.outline.map((entry) => entry.node_id);
        for (const nodeId of ids) assert.equal(typeof nodeId, "string");
        assert.equal(new Set(ids).size, ids.length);
      }),
    ),
    parameters,
  );
});

test("replacing generated nodes with their read-back Markdown preserves their tree and neighbors", () => {
  const representable = pageTreeArbitrary({
    maxDepth,
    emptyParagraphs: false,
    separateQuotes: true,
  });
  fc.assert(
    fc.property(representable, (description) =>
      freeing((keep) => {
        const generated = toWordgardTree(description);
        const lead = Paragraph.create([Leaf.text("Before", Mark.none)]);
        const tail = Paragraph.create([Leaf.text("After", Mark.none)]);
        const tree = schema.doc([lead, ...generated.content, tail]);
        const { doc, id } = pageWith(tree);
        keep(doc);
        const outline = projectReadContent(doc).outline;
        const targets = outline.slice(1, -1).map((node) => node.node_id);
        const markdown = projectReadContent(doc, { node_ids: targets })
          .nodes.map((node) => node.markdown)
          .join("\n\n");
        const replace = () =>
          A.change(A.clone(doc), (draft) =>
            applyPageOperation(draft, {
              operation: "edit_page",
              arguments: {
                operations: [
                  {
                    op: "replace_nodes",
                    node_id: targets[0],
                    through_node_id: targets.at(-1),
                    markdown,
                  },
                ],
              },
            }),
          );
        if (JSON.stringify(description).includes('"kind":"dataframe"')) {
          assert.throws(replace, { code: "markdownless_node" });
          return;
        }
        const after = keep(replace());
        assert.deepEqual(snapshot(decode(A.spans(after, textPath(id))).doc), snapshot(tree));
        const updated = projectReadContent(after).outline;
        assert.equal(updated[0].node_id, outline[0].node_id);
        assert.equal(updated.at(-1).node_id, outline.at(-1).node_id);
      }),
    ),
    parameters,
  );
});

test("targeted edits preserve unrelated node ids and comment anchors across generated structures", () => {
  fc.assert(
    fc.property(trees, (description) =>
      freeing((keep) => {
        const generated = toWordgardTree(description);
        const anchor = "Protected passage";
        const target = "Editable sentinel";
        const tree = schema.doc([
          Paragraph.create([Leaf.text(target, Mark.none)]),
          ...generated.content,
          Paragraph.create([Leaf.text(anchor, Mark.none)]),
        ]);
        const { doc, id } = pageWith(tree);
        keep(doc);
        const read = projectReadContent(doc, {});
        const { comments } = comment(doc, newCommentsDoc(), {
          action: "add",
          block_id: id,
          selected_text: anchor,
          body: "Keep this passage",
        });
        keep(comments);
        const after = keep(
          A.change(A.clone(doc), (draft) =>
            applyPageOperation(draft, {
              operation: "edit_page",
              arguments: {
                operations: [
                  {
                    op: "replace_match",
                    node_id: nodeAddressAt(doc, id, doc.blocks[id].richText.indexOf(target)),
                    match_text: target,
                    replacement: "Changed sentinel",
                  },
                ],
              },
            }),
          ),
        );
        const context = projectComments(after, comments)[0].selectionContext;
        assert.equal(context.status, "attached");
        assert.equal(context.text, anchor);
        assert.deepEqual(
          projectReadContent(after, {}).outline.map((node) => node.node_id),
          read.outline.map((node) => node.node_id),
        );
        const expected = schema.doc([
          Paragraph.create([Leaf.text("Changed sentinel", Mark.none)]),
          ...generated.content,
          Paragraph.create([Leaf.text(anchor, Mark.none)]),
        ]);
        assert.deepEqual(snapshot(decode(A.spans(after, textPath(id))).doc), snapshot(expected));
      }),
    ),
    parameters,
  );
});

// Comments hold the same rich text as a Page body, without dataframes.
const commentTrees = trees.filter(
  (description) => !JSON.stringify(description).includes('"kind":"dataframe"'),
);

test("comments store the editor's spans for generated trees, from either span form", () => {
  fc.assert(
    fc.property(commentTrees, (description) => {
      const tree = toWordgardTree(description);
      const spans = encode(tree);
      const { content, length } = commentSpansMeasure(spans);
      fc.pre(content && length <= 16000);
      return freeing((keep) => {
        const page = pageWith(schema.doc([Paragraph.create([Leaf.text("Anchor", Mark.none)])]));
        keep(page.doc);
        for (const written of [spans, encode(decode(spans).doc)]) {
          const { comments, result } = comment(
            page.doc,
            newCommentsDoc(),
            {
              action: "add",
              block_id: page.id,
            },
            {},
            { nativeSpans: written },
          );
          keep(comments);
          const message = comments.threads[result.thread_id].messages[result.message_id];
          const stored = A.spans(message, ["richText"]);
          assert.equal(message.body, undefined);
          // The adapter's form can differ in attrs it fills in (a link's empty
          // title); whatever it reads as is stored in the editor's form.
          const read = decode(written).doc;
          assert.deepEqual(snapshot(decode(stored).doc), snapshot(read));
          assert.deepEqual(plainSpans(stored), plainSpans(encode(read)), "the editor's form");
          if (written === spans) assert.deepEqual(plainSpans(stored), plainSpans(spans));
          // The limit counts text alone, so both forms measure the same.
          assert.equal(commentSpansMeasure(written).length, length);
        }
      });
    }),
    parameters,
  );
});
