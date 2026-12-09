/**
 * The agent guide for body-text search, at /llms/search.txt.
 *
 * search_pages' description (mcp.ts SEARCH_TOOL) is short and points here.
 * The guide exists where search is on, the default (worker/search-gate.ts):
 * /llms.txt links it there, and a deployment with search off neither links
 * it nor serves it, answering its path as an unknown guide. Every statement describes what
 * worker/search-catalog.ts does; the numbers come from its constants.
 */
import {
  SEARCH_DEFAULT_LIMIT,
  SEARCH_MAX_LIMIT,
  SEARCH_QUERY_MAX_LENGTH,
  SEARCH_QUERY_MAX_TERMS,
  SEARCH_SECTIONS_PER_PAGE,
} from "./worker/search-text.ts";

export const SEARCH_GUIDE_PATH = "/llms/search.txt";
const TITLE = "Search";

const json = (value: unknown) => `\n\`\`\`json\n${JSON.stringify(value, null, 2)}\n\`\`\`\n`;

/** The guide's line in /llms.txt. */
export const searchGuideIndex = (origin: string) =>
  `- [${TITLE}](${origin}${SEARCH_GUIDE_PATH}): Find Pages by words in their text with search_pages.`;

export function searchGuide(origin: string) {
  return `# Pages: ${TITLE}

search_pages finds Pages by words in their titles and bodies. list_pages with query matches titles only. Examples use the HTTP tool envelope; in MCP, call search_pages with the arguments object.

## What is searched

- Pages you own, including the Pages in Projects you own.
- Pages shared with you directly, by a grant that names your account.

Not searched: Pages you reach only as a Project member, Pages you reach only through a company or organization link, trashed Pages, comments, and link targets. For those, use list_pages (with project_id for a Project) and read_page.

An edit is searchable within about a minute.

## Ask
${json({ operation: "search_pages", arguments: { query: 'reservoir "nesting season"', limit: 5 } })}
- query: every word must match, by its stem, so nest also finds nesting. A "quoted phrase" matches those words in order. The last word also matches as a prefix. At most ${SEARCH_QUERY_MAX_LENGTH} characters and ${SEARCH_QUERY_MAX_TERMS} terms. An empty or absent query lists Pages by newest content.
- limit: 1 to ${SEARCH_MAX_LIMIT}, default ${SEARCH_DEFAULT_LIMIT}. There is no cursor: narrow the query to see other matches.
- sort: relevance (default) ranks by the text match, then by how recently the content changed. recent lists the newest content first.
- project_id: only Pages in that Project. It must be a Project you own; any other answers 404 search_scope_unavailable.
- access: owned or shared keeps only Pages of that kind. shared with project_id answers 400 invalid_arguments.

## Read the answer

The answer is { results, limit, sort, partial, indexing, principal }. Each result has page_id, title, url, source (owned or shared), content_updated_at and sections: up to ${SEARCH_SECTIONS_PER_PAGE} matching sections, best first. sections is empty when only the title matched.

Each section has heading, heading_path (the headings above it), anchor and node_id as read_page reports them, and snippet { text, marks }. marks are the [start, end] ranges of text that matched.

To read a match in full, call read_page with the result's page_id and section set to the section's heading. A match before the first heading has heading null: read the Page from the top. In chat, refer to a match by its title and result url (e.g. [Title](url) or the bare url), never by a raw or truncated page_id; inside a Page, use the <url> autolink instead.

## When a miss does not prove absence

- indexing { pending } counts your Pages that are not indexed yet. The first search starts the indexing; ask again shortly.
- partial: true means a Page could not be checked, or the search stopped at its candidate cap before filling limit.

In both cases a Page that matches may be missing from results. Fall back to list_pages and read_page with search.

## Related guides

[Pages entry point and authentication](${origin}/llms.txt)
`;
}
