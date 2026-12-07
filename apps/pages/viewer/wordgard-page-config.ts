// The Page document's editor vocabulary, shared by the editor
// (WordgardEditor.tsx) and the read-only card shell (card-shell.ts), so a
// card draws every node the way the Page does.
import { mathShapes, wordgardMathEditing } from "./wordgard-math.ts";
import { Wordgard, Decoration } from "wordgard/editor";
import { GardState } from "wordgard/state";
import { tables } from "wordgard/table";
import {
  blockDoc,
  paragraph,
  heading,
  lineBreak,
  strong,
  emphasis,
  code,
  codeBlock,
  codeBlockLanguage,
  bulletList,
  orderedList,
  blockquote,
} from "wordgard/schema";
import { tablePresentation } from "./wordgard-tables.ts";
import { PagesLink, elements } from "./wordgard-model.ts";
import { taskLists } from "./wordgard-task-lists.ts";
import { displaySymbols } from "./wordgard-symbols.ts";
import {
  wordgardCodeNewlines,
  wordgardForeignMarks,
  wordgardListStarts,
} from "./wordgard-binding.ts";
import { wordgardWidgets } from "./wordgard-widgets.ts";
import { wordgardDataframes } from "./wordgard-dataframes.ts";
import { wordgardViews } from "./wordgard-views.ts";
import { wordgardImages } from "./wordgard-images.ts";
import { codeHighlighting } from "./code-highlight.ts";

export type PageSourceStore = import("./page-source-store.ts").PageSourceStore;
export type ViewReplicasLike = import("./wordgard-views.ts").ViewReplicasLike;
export type SnapshotRasterizer = import("./view-output.ts").SnapshotRasterizer;

/** The block and mark node types every Page editor holds. */
export const pageNodes = () => [
  ...mathShapes,
  blockDoc(),
  paragraph(),
  heading(),
  lineBreak(),
  strong(),
  emphasis(),
  code(),
  bulletList(),
  orderedList(),
  taskLists(),
  blockquote(),
  codeBlock(),
];

/**
 * A read-only Page block with the editor's own widgets (Mermaid, dataframes,
 * highlighted code, task checkboxes, tables), and nothing that edits,
 * collaborates, comments, uploads or keeps history. Links draw as text: no
 * href. `eagerDataframes` loads every dataframe at once instead of when it
 * nears the viewport, for a shell nobody scrolls.
 *
 * With `views` and `sources` (a session's view replicas and source store),
 * each view node draws its chart near the viewport, as the editor does.
 * Without them a view node draws its own inert figure. An executable view
 * draws its title, unless `snapshotRasterizer` supplies the frame
 * rasterizer's text: then it draws a snapshot of its frame (view-output.ts).
 */
export function readOnlyPageConfig({
  pageId,
  eagerDataframes = false,
  views = null,
  sources = null,
  snapshotRasterizer = null,
}: {
  pageId: string;
  eagerDataframes?: boolean;
  views?: ViewReplicasLike | null;
  sources?: PageSourceStore | null;
  snapshotRasterizer?: SnapshotRasterizer | null;
}) {
  return [
    ...pageNodes(),
    tables({ cellContent: "inline", cellSpanning: false }),
    tablePresentation,
    GardState.schemaElement.of(elements),
    Decoration.Mark.shape(PagesLink, { element: "a", attributes: () => ({}) }),
    wordgardWidgets(),
    ...wordgardMathEditing(),
    wordgardDataframes({ pageId, eager: eagerDataframes, sources }),
    ...(views && sources
      ? [wordgardViews({ views, sources, card: true, snapshotRasterizer })]
      : []),
    wordgardImages(),
    wordgardCodeNewlines,
    wordgardForeignMarks,
    wordgardListStarts,
    codeHighlighting,
    displaySymbols,
    GardState.readOnly.of(true),
    Wordgard.editable.of(false),
    codeBlockLanguage(),
  ];
}
