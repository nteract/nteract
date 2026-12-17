// The longest Page title an agent may write, in UTF-16 code units, shared by
// create_page and set_title (model/page.ts, worker/index.ts), the tool
// schemas (mcp.ts) and the listings that show a title (worker/catalog.ts).
export const MAX_PAGE_TITLE = 500;

// The longest title agents are asked to write, in characters. The Page header
// shows a title on one line, about this many characters at a desktop width.
// A longer one is stored as sent and answered with the advisory
// title_too_long warning (model/title-length-warning.ts).
export const SUGGESTED_PAGE_TITLE = 60;
