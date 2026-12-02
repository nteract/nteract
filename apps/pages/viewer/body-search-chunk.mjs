// @ts-check
// The library's body search as one lazily loaded chunk
// (body-search-loader.mjs imports it). Nothing in app.js's static graph
// imports this module or the modules it re-exports;
// scripts/viewer-chunks.mjs criticalPath refuses a build where it does.
export { BodySearch, bodySearchView } from "./body-search.mjs";
export { BodySearchSection, SEARCH_COVERAGE } from "./BodySearchSection.jsx";
