// The library's and Go to's body search as one lazily loaded chunk
// (body-search-loader.ts imports it). Nothing in app.js's static graph
// imports this module or the modules it re-exports;
// scripts/viewer-chunks.mjs criticalPath refuses a build where it does.
import "./shell-shared.ts";
export { BodySearch, bodySearchView } from "./body-search.ts";
export { BodySearchSection } from "./BodySearchSection.tsx";
export { snippetSegments } from "./search-snippet.ts";
