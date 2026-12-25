// The Page document's editor vocabulary, shared by the editor
// (WordgardEditor.tsx), the read-only card shell (card-shell.ts) and the
// render page (render-page.ts), so a card and a render draw every node the
// way the Page does.
import { mathShapes, wordgardMathEditing } from "./wordgard-math.ts";
import { iconShapes } from "./wordgard-icons.ts";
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
  wordgardListJoins,
  wordgardListStarts,
} from "./wordgard-binding.ts";
import { wordgardWidgets } from "./wordgard-widgets.ts";
import { wordgardDataframes } from "./wordgard-dataframes.ts";
import { wordgardViews } from "./wordgard-views.ts";
import {
  readOnlyTables,
  wordgardLiveTables,
  type LiveTableSession,
} from "./wordgard-live-tables.ts";
import { wordgardImages } from "./wordgard-images.ts";
import { codeHighlighting } from "./code-highlight.ts";

export type PageSourceStore = import("./page-source-store.ts").PageSourceStore;
export type ViewReplicasLike = import("./wordgard-views.ts").ViewReplicasLike;
export type SnapshotRasterizer = import("./view-output.ts").SnapshotRasterizer;
export type RenderAssets = import("./render-assets.ts").RenderAssets;
export type FixedTheme = import("./wordgard-views.ts").ViewTheme;

/** The block and mark node types every Page editor holds. */
export const pageNodes = () => [
  ...mathShapes,
  ...iconShapes,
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
 *
 * The defaults draw a card. A render page passes `card: false`, so each view
 * mounts live in its sandboxed frame, as on an open Page; `eager`, so views
 * and images load at once; `assets` (render-assets.ts), the addresses its
 * images and pinned datasets load from; `theme`, the fixed theme its
 * images' dark variants and executable views follow; `sourcesAnswer$`,
 * what its reader knows about the sources document, so a view whose sources
 * document can't be read says so instead of drawing without its data; and
 * `stateDoc$`, the read-only `pages.state` stream so views with persistence
 * hydrate their live shared and channel values.
 */
export function readOnlyPageConfig({
  pageId,
  eagerDataframes = false,
  views = null,
  tables: liveTables = null,
  sources = null,
  snapshotRasterizer = null,
  card = true,
  eager = false,
  assets = null,
  theme = null,
  sourcesAnswer$ = null,
  stateDoc$ = null,
}: {
  pageId: string;
  eagerDataframes?: boolean;
  views?: ViewReplicasLike | null;
  tables?: LiveTableSession["tables"] | null;
  sources?: PageSourceStore | null;
  snapshotRasterizer?: SnapshotRasterizer | null;
  card?: boolean;
  eager?: boolean;
  assets?: RenderAssets | null;
  theme?: FixedTheme | null;
  sourcesAnswer$?:
    | import("rxjs").Observable<import("./page-source-store.ts").SourcesAnswerState>
    | null;
  stateDoc$?: import("./wordgard-views.ts").StateDocStream | null;
}) {
  const images =
    eager || assets || theme ? { eager, address: assets?.address ?? null, theme } : null;
  return [
    ...pageNodes(),
    tables({ cellContent: "inline", cellSpanning: false }),
    tablePresentation,
    GardState.schemaElement.of(elements),
    Decoration.Mark.shape(PagesLink, { element: "a", attributes: () => ({}) }),
    wordgardWidgets(),
    ...wordgardMathEditing(),
    wordgardDataframes({
      pageId,
      eager: eagerDataframes,
      sources,
      ...(assets && { request: assets.request }),
    }),
    ...(views && sources
      ? [
          wordgardViews({
            views,
            sources,
            sourcesAnswer$,
            stateDoc$,
            card,
            snapshotRasterizer,
            eager,
            theme,
          }),
        ]
      : []),
    ...(liveTables
      ? [wordgardLiveTables({ pageId, eager, session: readOnlyTables(liveTables) })]
      : []),
    wordgardImages({ loading: images }),
    wordgardCodeNewlines,
    wordgardForeignMarks,
    wordgardListStarts,
    wordgardListJoins,
    codeHighlighting,
    displaySymbols,
    GardState.readOnly.of(true),
    Wordgard.editable.of(false),
    codeBlockLanguage(),
  ];
}
