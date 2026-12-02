// What is open in this tab, for components deep inside its UI that draw
// links: comments (CommentRichText.tsx) and Page blocks
// (WordgardEditor.tsx) leave links to what is open without a glyph
// (page-link-shape.ts). The shell (main.tsx) provides both.
//
// - CurrentPage: the Page open now, from the session; null on other screens.
// - CurrentProject: the Project whose content is open now (its route, or its
//   content document); null otherwise, including in an ordinary Page of a
//   Project, where a link to the Project still gets its glyph.
import { createContext } from "react";

const initialId: string | null = null;

export const CurrentPage = createContext(initialId as string | null);
export const CurrentProject = createContext(initialId as string | null);
