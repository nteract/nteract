import assert from "node:assert/strict";
import { test } from "node:test";
import * as A from "@automerge/automerge";
import featureFile from "./features.json" with { type: "json" };
import { MARK_REGISTRY } from "./marks.ts";
import { applyPageOperation, createPageData, initializePage, orderedBlockIds } from "./page.ts";
import { applyComment } from "./comments.ts";
import { nodeAddresses } from "./addresses.ts";
import { newCommentsDoc } from "./comments-test-support.mjs";
import {
  BUILD_FEATURES,
  FEATURE_REGISTRY,
  MALFORMED_FEATURE,
  SCHEMA_GATE_INITIAL,
  documentFeatures,
  featureRegistry,
  installFeatureRegistryForTests,
  markFeatures,
  missingFeatures,
  parseDeclaredFeatures,
  requireSupportedSchema,
  schemaGate,
  schemaGateStep,
  schemaStampRefusal,
  spanFeatures,
  stampFeatures,
  unsupportedFeatures,
} from "./schema-features.ts";

// A test-only registry: highlight and native tables become non-baseline, on
// top of the real features.
const FIXTURE = featureRegistry(
  {
    version: 1,
    features: [
      ...featureFile.features,
      { id: "test-highlight", description: "Highlights, for tests." },
      { id: "test-tables", description: "Native tables, for tests.", blocks: ["table"] },
    ],
  },
  {
    marks: MARK_REGISTRY.marks.map((mark) =>
      mark.name === "highlight" ? { ...mark, feature: "test-highlight" } : mark,
    ),
  },
);

function withFixture(t) {
  t.after(installFeatureRegistryForTests(FIXTURE));
}

const identity = { principal: "account:one", displayName: "One", driver: "Browser" };
/** A Page as a build before any non-baseline feature wrote it: unstamped.
 * A new Page carries the comments-doc stamp; that case is tested below. */
function page(markdown = "We ship on Friday.") {
  return A.change(A.from(createPageData({ pageId: "page_fixture", title: "Plan" })), (draft) => {
    initializePage(draft, markdown);
    const rest = documentFeatures(draft).filter((id) => id !== "comments-doc");
    if (rest.length) draft.schema = { features: rest };
    else delete draft.schema;
  });
}
/** A comment written to a comments document anchored in `anchor`. The stamp
 * its content needs lands in the comments document. */
const commentOn = (anchor, input) => (draft) =>
  applyComment(draft, input, identity, undefined, { page: anchor, role: "editor" });
function edit(doc, operations) {
  return A.change(doc, (draft) =>
    applyPageOperation(draft, { operation: "edit_page", arguments: { operations } }),
  );
}
function patch(doc, operations) {
  return A.change(doc, (draft) =>
    applyPageOperation(draft, { operation: "edit_page", arguments: { operations } }),
  );
}
const stamped = (features) =>
  A.change(page(), (draft) => {
    draft.schema = { features };
  });

test("today's registry: strikethrough, horizontal rules, dataframes, views and the preserved-block conversion", () => {
  assert.deepEqual(BUILD_FEATURES, [
    "callout",
    "comment-agent",
    "comment-cells",
    "comment-quote",
    "comments-doc",
    "components",
    "dataframe",
    "dataframe-source",
    "footnotes",
    "horizontal-rule",
    "icons",
    "image-theme-variants",
    "latex-math",
    "preserved-markdown-converted",
    "strike",
    "view",
  ]);
  assert.deepEqual(
    MARK_REGISTRY.marks.filter((mark) => mark.feature).map((mark) => [mark.name, mark.feature]),
    [["strike", "strike"]],
  );
  assert.deepEqual([...FEATURE_REGISTRY.marks], [["strike", "strike"]]);
  assert.deepEqual(
    [...FEATURE_REGISTRY.blocks],
    [
      ["footnote-ref", "footnotes"],
      ["inline-math", "latex-math"],
      ["display-math", "latex-math"],
      ["horizontal-rule", "horizontal-rule"],
      ["dataframe", "dataframe"],
      ["view", "view"],
      ["icon", "icons"],
      ["component", "components"],
      ["callout", "callout"],
    ],
  );
});

// A build from before these features opens such a Page read-only, rather than
// dropping marks or blocks it can't read.
test("strikethrough and horizontal rules stamp their features in the same change", () => {
  const anchor = page();
  const cases = [
    // A new Page also says its comments live in their own document.
    ["create", (draft) => initializePage(draft, "Old ~~plan~~."), ["comments-doc", "strike"]],
    [
      "insert_markdown",
      (draft) =>
        applyPageOperation(draft, {
          operation: "edit_page",
          arguments: { operations: [{ op: "insert_markdown", markdown: "Above\n\n---\n\nBelow" }] },
        }),
      ["horizontal-rule"],
    ],
    [
      "format_match",
      (draft) =>
        applyPageOperation(draft, {
          operation: "edit_page",
          arguments: {
            operations: [
              {
                op: "format_match",
                node_id: nodeAddresses(draft, orderedBlockIds(draft)[0])[0],
                match_text: "Friday",
                add: { strike: true },
              },
            ],
          },
        }),
      ["strike"],
    ],
    [
      "comment",
      commentOn(anchor, {
        action: "add",
        block_id: orderedBlockIds(anchor)[0],
        body: "Drop ~~this~~.",
        body_format: "markdown",
      }),
      ["strike"],
    ],
  ];
  for (const [name, write, expected] of cases) {
    const before =
      name === "create"
        ? A.from(createPageData({ pageId: "p", title: "x" }))
        : name === "comment"
          ? newCommentsDoc()
          : page();
    const after = A.change(before, write);
    const changes = A.getChanges(before, after);
    assert.equal(changes.length, 1, name);
    const [applied] = A.applyChanges(A.load(A.save(before)), changes);
    assert.deepEqual(documentFeatures(applied), expected, name);
    // A build without the feature reads the Page as read-only.
    assert.deepEqual(unsupportedFeatures(applied, []), expected, name);
    assert.equal(schemaGate(applied, []).editable, false, name);
    assert.throws(() => requireSupportedSchema(applied, []), {
      code: "unsupported_schema_feature",
    });
  }
});

test("the registry refuses ids and references that don't line up", () => {
  const marks = { marks: [{ name: "em" }] };
  for (const [features, markFile, message] of [
    [{ features: [{ id: "Bad", description: "x" }] }, marks, /Invalid schema feature id/],
    [
      {
        features: [
          { id: "a", description: "x" },
          { id: "a", description: "y" },
        ],
      },
      marks,
      /listed twice/,
    ],
    [{ features: [{ id: "a" }] }, marks, /needs a description/],
    [
      {
        features: [
          { id: "a", description: "x", blocks: ["table"] },
          { id: "b", description: "y", blocks: ["table"] },
        ],
      },
      marks,
      /two schema features/,
    ],
    [{ features: [] }, { marks: [{ name: "em", feature: "nope" }] }, /unknown schema feature/],
  ])
    assert.throws(() => featureRegistry(features, markFile), message);
  assert.deepEqual(FIXTURE.ids, [...BUILD_FEATURES, "test-highlight", "test-tables"].sort());
});

test("an unstamped document is editable and reports no features", () => {
  const doc = page();
  assert.equal(doc.schema, undefined);
  assert.deepEqual(documentFeatures(doc), []);
  assert.deepEqual(unsupportedFeatures(doc), []);
  assert.deepEqual(schemaGate(doc), { editable: true, unsupported: [], refused: false });
  assert.doesNotThrow(() => requireSupportedSchema(doc));
});

test("the reader gate is the stamp minus the build's features", () => {
  const doc = stamped(["test-tables", "future-feature", "test-tables"]);
  assert.deepEqual(documentFeatures(doc), ["future-feature", "test-tables"]);
  assert.deepEqual(unsupportedFeatures(doc), ["future-feature", "test-tables"]);
  assert.deepEqual(unsupportedFeatures(doc, ["test-tables"]), ["future-feature"]);
  assert.deepEqual(unsupportedFeatures(doc, ["future-feature", "test-tables"]), []);
  assert.deepEqual(schemaGate(doc, ["test-tables"]), {
    editable: false,
    unsupported: ["future-feature"],
    refused: false,
  });
  assert.equal(schemaGate(doc, ["future-feature", "test-tables"]).editable, true);
  // Other keys under schema are ignored; only feature ids gate.
  const extended = A.change(page(), (draft) => {
    draft.schema = { note: "later" };
  });
  assert.deepEqual(unsupportedFeatures(extended), []);
});

test("a malformed stamp fails closed", () => {
  for (const schema of ["text", { features: "x" }, { features: [1] }]) {
    const doc = A.change(page(), (draft) => {
      draft.schema = schema;
    });
    assert.deepEqual(unsupportedFeatures(doc, FIXTURE.ids), [MALFORMED_FEATURE]);
    assert.throws(() => A.change(doc, (draft) => stampFeatures(draft, ["test-tables"])), {
      message: /malformed/,
    });
  }
});

test("the host refuses a write it can't express, with a code", () => {
  const doc = stamped(["future-feature"]);
  assert.throws(
    () => requireSupportedSchema(doc),
    (error) =>
      error.status === 409 &&
      error.code === "unsupported_schema_feature" &&
      error.details.features.join() === "future-feature" &&
      /future-feature/.test(error.message),
  );
  assert.doesNotThrow(() => requireSupportedSchema(doc, ["future-feature"]));
});

test("span and mark features follow the registry", () => {
  const spans = [
    { type: "block", value: { type: "table-cell", parents: ["table", "table-row"], attrs: {} } },
    { type: "text", value: "x", marks: { highlight: "yellow", strong: true } },
  ];
  assert.deepEqual(spanFeatures(spans, FIXTURE), ["test-highlight", "test-tables"]);
  assert.deepEqual(spanFeatures(spans), []);
  assert.deepEqual(markFeatures(["strong", "highlight"], FIXTURE), ["test-highlight"]);
  assert.deepEqual(markFeatures(["highlight"]), []);
});

test("baseline content never writes a stamp", (t) => {
  withFixture(t);
  let doc = page("Some **bold** and *em* text with [a link](https://example.org).");
  const id = orderedBlockIds(doc)[0];
  doc = patch(doc, [
    {
      op: "format_match",
      node_id: nodeAddresses(doc, id)[0],
      match_text: "text",
      add: { code: true },
    },
  ]);
  const comments = A.change(
    newCommentsDoc(),
    commentOn(doc, {
      action: "add",
      block_id: id,
      body: "**Looks** good",
      body_format: "markdown",
    }),
  );
  assert.equal(doc.schema, undefined);
  assert.equal(comments.schema, undefined);
});

test("a writer stamps a feature in the same change as the content needing it", (t) => {
  withFixture(t);
  const anchor = page();
  const cases = [
    [
      "create",
      () => A.from(createPageData({ pageId: "page_fixture", title: "Plan" })),
      (draft) => initializePage(draft, "A <mark>flagged</mark> idea."),
      ["comments-doc", "test-highlight"],
    ],
    [
      "insert_markdown",
      () => page(),
      (draft) =>
        applyPageOperation(draft, {
          operation: "edit_page",
          arguments: { operations: [{ op: "insert_markdown", markdown: "| a | b |\n| - | - |" }] },
        }),
      ["test-tables"],
    ],
    [
      "format_match",
      () => page(),
      (draft) =>
        applyPageOperation(draft, {
          operation: "edit_page",
          arguments: {
            operations: [
              {
                op: "format_match",
                node_id: nodeAddresses(draft, orderedBlockIds(draft)[0])[0],
                match_text: "Friday",
                add: { highlight: "green" },
              },
            ],
          },
        }),
      ["test-highlight"],
    ],
    [
      "comment",
      () => newCommentsDoc(),
      commentOn(anchor, {
        action: "add",
        block_id: orderedBlockIds(anchor)[0],
        body: "Is <mark>this</mark> final?",
        body_format: "markdown",
      }),
      ["test-highlight"],
    ],
  ];
  for (const [name, start, write, expected] of cases) {
    const before = start();
    const after = A.change(before, write);
    assert.deepEqual(documentFeatures(after), expected, name);
    const changes = A.getChanges(before, after);
    assert.equal(changes.length, 1, `${name} writes one change`);
    // The change that carries the stamp also carries the content.
    const content = A.load(A.save(before));
    const [applied] = A.applyChanges(content, changes);
    assert.deepEqual(documentFeatures(applied), expected, name);
  }
});

test("replace_match carries a shared non-baseline mark and its stamp", (t) => {
  withFixture(t);
  let doc = page("A <mark>flagged</mark> idea.");
  assert.deepEqual(documentFeatures(doc), ["test-highlight"]);
  // A document stamped by an earlier writer keeps its id; replace_match re-adds
  // nothing when the id is already present.
  const id = orderedBlockIds(doc)[0];
  const heads = A.getHeads(doc);
  doc = patch(doc, [
    {
      op: "replace_match",
      node_id: nodeAddresses(doc, id)[0],
      match_text: "flagged",
      replacement: "noted",
    },
  ]);
  assert.deepEqual(documentFeatures(doc), ["test-highlight"]);
  assert.deepEqual(
    A.diff(doc, heads, A.getHeads(doc)).filter((patch) => patch.path[0] === "schema"),
    [],
  );
});

test("ids are never removed, even when the content that needed them is gone", (t) => {
  withFixture(t);
  let doc = page("A <mark>flagged</mark> idea.\n\n| a | b |\n| - | - |");
  assert.deepEqual(documentFeatures(doc), ["test-highlight", "test-tables"]);
  const id = orderedBlockIds(doc)[0];
  const nodes = nodeAddresses(doc, id);
  doc = edit(doc, [
    {
      op: "replace_nodes",
      node_id: nodes[0],
      through_node_id: nodes.at(-1),
      markdown: "Plain now.",
    },
  ]);
  doc = edit(doc, [{ op: "delete_node", node_id: nodeAddresses(doc, id)[0] }]);
  assert.deepEqual(documentFeatures(doc), ["test-highlight", "test-tables"]);
});

test("concurrent first stamps both survive, and the next writer consolidates them", () => {
  // Both writers create `schema` on an unstamped Page. Automerge shows one
  // value and keeps the other as a conflict; the reader reads both.
  const base = page();
  const left = A.change(A.clone(base), (draft) => stampFeatures(draft, ["zeta", "alpha"]));
  const right = A.change(A.clone(base), (draft) => stampFeatures(draft, ["alpha", "mid"]));
  const merged = A.merge(left, right);
  assert.ok(A.getConflicts(merged, "schema"));
  assert.deepEqual(documentFeatures(merged), ["alpha", "mid", "zeta"]);
  assert.deepEqual(unsupportedFeatures(merged, ["alpha", "zeta"]), ["mid"]);
  // A writer adds only what is missing and copies the conflict's ids into the
  // visible list, keeping it sorted.
  const next = A.change(merged, (draft) => {
    assert.deepEqual(stampFeatures(draft, ["mid", "beta"]), ["beta"]);
  });
  assert.deepEqual(documentFeatures(next), ["alpha", "beta", "mid", "zeta"]);
  assert.deepEqual([...next.schema.features], ["alpha", "beta", "mid", "zeta"]);
});

test("concurrent features lists under one schema both survive", () => {
  const base = A.change(page(), (draft) => {
    draft.schema = {};
  });
  const left = A.change(A.clone(base), (draft) => stampFeatures(draft, ["left"]));
  const right = A.change(A.clone(base), (draft) => stampFeatures(draft, ["right"]));
  assert.deepEqual(documentFeatures(A.merge(left, right)), ["left", "right"]);
});

test("any write repairs concurrent first stamps in its own change, without a new feature", (t) => {
  withFixture(t);
  const base = page();
  const left = A.change(A.clone(base), (draft) => stampFeatures(draft, ["test-tables"]));
  const right = A.change(A.clone(base), (draft) => stampFeatures(draft, ["test-highlight"]));
  const merged = A.merge(left, right);
  assert.ok(A.getConflicts(merged, "schema"));
  assert.equal(merged.schema.features.length, 1, "the visible list is incomplete");
  // A baseline host write: a title change touches no rich text.
  const repaired = edit(A.clone(merged), [{ op: "set_title", title: "Renamed" }]);
  assert.equal(A.getChanges(merged, repaired).length, 1);
  assert.deepEqual([...repaired.schema.features], ["test-highlight", "test-tables"]);
  assert.deepEqual(documentFeatures(repaired), ["test-highlight", "test-tables"]);
  // A write with nothing to repair leaves the stamp alone.
  const heads = A.getHeads(repaired);
  const later = edit(repaired, [{ op: "set_title", title: "Again" }]);
  assert.deepEqual(
    A.diff(later, heads, A.getHeads(later)).filter((patch) => patch.path[0] === "schema"),
    [],
  );
  // The repair alone, with no ids, as the browser runs it after every change.
  const direct = A.change(merged, (draft) => assert.deepEqual(stampFeatures(draft), []));
  assert.deepEqual([...direct.schema.features], ["test-highlight", "test-tables"]);
  // Unstamped documents get no stamp from a baseline write.
  assert.equal(edit(page(), [{ op: "set_title", title: "x" }]).schema, undefined);
});

test("declared build features parse strictly", () => {
  assert.deepEqual(parseDeclaredFeatures(undefined), []);
  assert.deepEqual(parseDeclaredFeatures(null), []);
  assert.deepEqual(parseDeclaredFeatures(""), []);
  assert.deepEqual(parseDeclaredFeatures("b,a,b"), ["a", "b"]);
  for (const bad of ["A", "a,,b", "a b", ",", Array(65).fill("a").join(",")])
    assert.equal(parseDeclaredFeatures(bad), null, bad);
  assert.deepEqual(missingFeatures(["b", "a", "a"], ["b"]), ["a"]);
});

// States × events for the viewer's schema gate (schemaGateStep).
test("schema gate: every state and event", () => {
  const unstamped = page();
  const stampedDoc = stamped(["future"]);
  const moreDoc = stamped(["future", "later"]);
  const build = ["known"];
  const editable = SCHEMA_GATE_INITIAL;
  const readOnly = schemaGateStep(editable, { type: "observe", doc: stampedDoc }, build).gate;
  const refusedGate = schemaGateStep(editable, { type: "refused" }, build).gate;
  const both = schemaGateStep(readOnly, { type: "refused" }, build).gate;
  assert.deepEqual(both, { editable: false, unsupported: ["future"], refused: true });
  const states = {
    editable,
    "read-only (stamp)": readOnly,
    "read-only (host refused)": refusedGate,
    "read-only (stamp and host refused)": both,
  };
  const events = {
    "open or change with no unknown stamp": { type: "observe", doc: unstamped },
    "open with an unknown stamp": { type: "observe", doc: stampedDoc },
    "remote stamp adds another id": { type: "observe", doc: moreDoc },
    "host refuses a receipt": { type: "refused" },
    "local edit attempted": { type: "edit" },
    reload: { type: "reload" },
  };
  // [editable after, unsupported after, refused after, edit allowed]
  const expected = {
    editable: {
      "open or change with no unknown stamp": [true, [], false, true],
      "open with an unknown stamp": [false, ["future"], false, false],
      "remote stamp adds another id": [false, ["future", "later"], false, false],
      "host refuses a receipt": [false, [], true, false],
      "local edit attempted": [true, [], false, true],
      reload: [true, [], false, true],
    },
    "read-only (stamp)": {
      "open or change with no unknown stamp": [false, ["future"], false, false],
      "open with an unknown stamp": [false, ["future"], false, false],
      "remote stamp adds another id": [false, ["future", "later"], false, false],
      "host refuses a receipt": [false, ["future"], true, false],
      "local edit attempted": [false, ["future"], false, false],
      reload: [true, [], false, true],
    },
    "read-only (host refused)": {
      "open or change with no unknown stamp": [false, [], true, false],
      "open with an unknown stamp": [false, ["future"], true, false],
      "remote stamp adds another id": [false, ["future", "later"], true, false],
      "host refuses a receipt": [false, [], true, false],
      "local edit attempted": [false, [], true, false],
      reload: [true, [], false, true],
    },
    "read-only (stamp and host refused)": {
      "open or change with no unknown stamp": [false, ["future"], true, false],
      "open with an unknown stamp": [false, ["future"], true, false],
      "remote stamp adds another id": [false, ["future", "later"], true, false],
      "host refuses a receipt": [false, ["future"], true, false],
      "local edit attempted": [false, ["future"], true, false],
      reload: [true, [], false, true],
    },
  };
  assert.deepEqual(Object.keys(expected), Object.keys(states));
  for (const [stateName, state] of Object.entries(states))
    for (const [eventName, event] of Object.entries(events)) {
      const { gate, allowed } = schemaGateStep(state, event, build);
      assert.deepEqual(
        [gate.editable, [...gate.unsupported], gate.refused, allowed],
        expected[stateName][eventName],
        `${stateName} × ${eventName}`,
      );
    }
  // An unchanged gate keeps its identity, so the session emits nothing.
  assert.equal(
    schemaGateStep(readOnly, { type: "observe", doc: stampedDoc }, build).gate,
    readOnly,
  );
  assert.throws(() => schemaGateStep(editable, { type: "nope" }), /Unknown schema gate event/);
  // A build that has every stamped id stays editable.
  assert.equal(
    schemaGateStep(editable, { type: "observe", doc: moreDoc }, ["future", "later"]).gate,
    editable,
  );
});

test("documentFeatures and schemaStampRefusal read historical A.view heads and preserve in-progress A.change drafts", () => {
  const stamped = A.change(A.from({ title: "T", blocks: {} }), (draft) => {
    draft.schema = { features: ["comments-doc", "strike"] };
  });
  const beforeHeads = A.getHeads(stamped);
  const removed = A.change(stamped, (draft) => {
    draft.schema.features.splice(1, 1);
  });
  const historicalView = A.view(removed, beforeHeads);
  assert.deepEqual(documentFeatures(historicalView), ["comments-doc", "strike"]);
  assert.deepEqual(documentFeatures(removed), ["comments-doc"]);
  // Same-handle `before` (`A.view`) vs `after` catches removed features.
  assert.equal(schemaStampRefusal(removed, { before: historicalView })?.kind, "removed");
  assert.deepEqual(schemaStampRefusal(removed, { before: historicalView })?.features, ["strike"]);

  // Calling documentFeatures/stampFeatures inside A.change after pending ops
  // must never drop the in-progress transaction.
  const committed = A.change(A.from({ title: "Draft", blocks: {} }), (draft) => {
    draft.blocks.b1 = { position: new A.RawString("a0"), richText: "" };
    stampFeatures(draft, ["comments-doc"]);
  });
  assert.ok(committed.blocks.b1, "in-progress writes survived stampFeatures");
  assert.deepEqual(documentFeatures(committed), ["comments-doc"]);
});
