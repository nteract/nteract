import test from "node:test";
import assert from "node:assert/strict";
import featureFile from "./features.json" with { type: "json" };
import { MARK_REGISTRY } from "./marks.ts";
import {
  BLOCK_SYNTAX,
  MARK_SYNTAX,
  NODE_OPERATIONS,
  checkCoverage,
  markdownRules,
  markdownSyntax,
  pageLinks,
  richContentGuide,
  richContentInstructions,
} from "./rich-content-guide.ts";
import { CODE_LANGUAGES } from "../shared/code-languages.ts";
import { tools } from "../mcp.ts";
import { agentSubGuide } from "../agent-guide.ts";

test("a new mark or feature block can't ship without an agent write path", () => {
  assert.doesNotThrow(() => checkCoverage());
  const marks = {
    ...MARK_REGISTRY,
    marks: [...MARK_REGISTRY.marks, { name: "underline", value: { type: "flag" } }],
  };
  assert.throws(() => checkCoverage(marks), /No agent syntax for marks: underline/);
  const features = {
    ...featureFile,
    features: [
      ...featureFile.features,
      { id: "future-box", description: "x", blocks: ["future-box"] },
    ],
  };
  assert.throws(
    () => checkCoverage(MARK_REGISTRY, features),
    /No agent write path for blocks: future-box/,
  );
});

test("a block with no Markdown form is covered by its node operation", () => {
  assert.ok(featureFile.features.some((feature) => feature.blocks?.includes("dataframe")));
  assert.equal(
    BLOCK_SYNTAX.some(([type]) => type === "dataframe"),
    false,
  );
  assert.ok(NODE_OPERATIONS.some(([type]) => type === "dataframe"));
  assert.match(richContentGuide(), /insert_node with type "dataframe"/);
});

const editOps = ["format_match", "occurrence", "all:true", "replacement_markdown", "set_node"];

test("server instructions carry only the Markdown rules Pages adds, and /llms/rich-content.txt the full syntax", () => {
  const instructions = richContentInstructions("https://pages.example");
  assert.ok(instructions.includes(markdownRules()));
  assert.ok(instructions.includes(MARK_SYNTAX.highlight));
  assert.ok(instructions.includes(MARK_SYNTAX.color));
  assert.match(instructions, /```mermaid diagrams/);
  assert.match(instructions, /unsupported_markdown/);
  assert.ok(instructions.includes("[text](#anchor)"), "heading links are described");
  assert.ok(instructions.endsWith("https://pages.example/llms/rich-content.txt."));
  // Tool schemas don't repeat Markdown syntax an agent already knows.
  const markdown = tools.find((tool) => tool.name === "create_page").inputSchema.properties.markdown
    .description;
  assert.equal(markdown?.includes(BLOCK_SYNTAX[0][1]) ?? false, false);
  const guide = agentSubGuide("/llms/rich-content.txt", {
    NOTEBOOK_CLOUD_PUBLIC_ORIGIN: "https://pages.example",
  });
  const syntax = [...Object.values(MARK_SYNTAX), ...BLOCK_SYNTAX.map(([, text]) => text)];
  for (const piece of syntax)
    assert.ok(guide.includes(piece), `/llms/rich-content.txt lacks ${piece}`);
  assert.ok(guide.includes(markdownSyntax()));
  assert.match(guide, /Escaping & HTML.*<span data-text-color=/);
  const fields = tools.find((tool) => tool.name === "edit_page").inputSchema.properties.operations
    .items.properties;
  assert.deepEqual(fields.add.properties.color.enum, [
    "red",
    "orange",
    "green",
    "blue",
    "purple",
    "gray",
  ]);
  assert.deepEqual(fields.add.properties.variant.enum, ["light"]);
  assert.match(fields.add.properties.variant.description, /mute default text/);
  assert.ok(fields.add.description.includes('{"variant":"light"}'));
  assert.ok(fields.remove.items.enum.includes("color"));
});

test("edit_page advertises set_node, occurrence, all and replacement_markdown", () => {
  const patch = tools.find((tool) => tool.name === "edit_page");
  const operation = patch.inputSchema.properties.operations.items;
  for (const name of ["replace_match", "format_match", "set_node", "delete_node", "replace_nodes"])
    assert.ok(operation.properties.op.enum.includes(name), name);
  for (const field of ["replacement_markdown", "occurrence", "type", "attrs", "node_id"])
    assert.ok(operation.properties[field], field);
  assert.equal(operation.properties.all.type, "boolean");
  assert.match(patch.description, /set_node/);
});

test("edit_page takes delete_node by node_id, and the guides say where the id comes from", async () => {
  const editPage = tools.find((tool) => tool.name === "edit_page");
  assert.ok(editPage.inputSchema.properties.operations.items.properties.node_id);
  const { typedReadFields } = await import("./rich-content-guide.ts");
  assert.match(typedReadFields(), /node_id names a top-level node/);
  const errors = agentSubGuide("/llms/errors.txt", {
    NOTEBOOK_CLOUD_PUBLIC_ORIGIN: "https://pages.example",
  });
  assert.match(errors, /- node_not_found:/);
  assert.match(errors, /- nodes_would_join:/);
  assert.match(errors, /delete_node it by its node_id/);
});

test("the typed-field guide names every agent type a read can report", async () => {
  const { typedReadFields } = await import("./rich-content-guide.ts");
  const text = typedReadFields();
  const names = [
    "bullet-list",
    "ordered-list",
    "task-list",
    "pages-opaque",
    "unknown",
    "code-block",
  ];
  for (const name of names) assert.ok(text.includes(name), `typedReadFields lacks ${name}`);
});

test("/llms/rich-content.txt has the rich content section with the language menu", () => {
  const env = { NOTEBOOK_CLOUD_PUBLIC_ORIGIN: "https://pages.example" };
  const guide = agentSubGuide("/llms/rich-content.txt", env);
  const editing = agentSubGuide("/llms/editing.txt", env);
  assert.ok(guide.includes(richContentGuide()));
  assert.match(guide, /data-text-color="green" data-variant="light"/);
  assert.ok(guide.includes('data-text-color="gray" data-variant="light"'));
  assert.ok(editing.includes('{"variant":"light"}'));
  assert.ok(editing.includes('{"color":"red"}'));
  assert.ok(editing.includes('{"highlight":"red"}'));
  assert.ok(editing.includes('{"color":"red","variant":"light"}'));
  assert.ok(editing.includes("rows[0]"));
  assert.ok(editing.includes("cells[0]"));
  for (const language of CODE_LANGUAGES) assert.ok(guide.includes(language), language);
  for (const op of editOps) assert.ok(guide.includes(op), op);
  assert.match(guide, /Use <Icon \/> sparingly for semantic status markers and key callouts/);
  assert.match(editing, /"op": "set_node".*"checked": true/);
});

test("agents learn to link Pages and Projects with autolinks, wherever they read Markdown", () => {
  const sentence = pageLinks();
  assert.match(sentence, /autolink, <https:\/\/…\/p\/<page_id>>/);
  assert.match(sentence, /don't turn an autolink into \[Title\]\(url\)/);
  assert.ok(
    agentSubGuide("/llms/rich-content.txt", {
      NOTEBOOK_CLOUD_PUBLIC_ORIGIN: "https://pages.example",
    })
      .replace(/\s+/g, " ")
      .includes(sentence),
    "/llms/rich-content.txt includes full pageLinks",
  );
  assert.match(
    richContentInstructions("https://pages.example"),
    /autolinks <https:\/\/…\/p\/<id>> or <https:\/\/…\/project\/<id>>/,
  );
});
