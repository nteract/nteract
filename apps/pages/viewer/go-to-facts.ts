// What Go to's empty field says about a Page row (go-to-results.ts
// goToResting): when it was last active and where it lives, by the library's
// rules. The shell builds it and hands it to the picker, so the picker's chunk
// takes no listing module of its own. Pure: callers pass the clock.
import { activityAt, projectTitles } from "./listing.ts";
import { ITEMS_GROUP, SHARED_GROUP } from "./library-groups.ts";
import { compactAge, toDate } from "./relative-time.ts";

export type GoToFactsPage = {
  project_id?: string | null;
  shared?: boolean;
  updated_at?: string | null;
  content_updated_at?: string | null;
  [key: string]: unknown;
};

/**
 * `facts(page, now)` for the account's `projects`: the time the library
 * sorts by (listing.ts activityAt), its short age at `now`, and where the
 * Page lives as library rows label it (listing.ts pageRow): its Project's
 * title when the host disclosed one, else "Shared with you" or "Your items".
 */
export function goToFacts(
  projects: readonly { project_id: string; title?: string | null }[] | null | undefined,
) {
  const titles = projectTitles(projects);
  return (page: GoToFactsPage, now: number) => {
    const at = toDate(activityAt(page))?.getTime() ?? null;
    return {
      at,
      age: at === null ? "" : compactAge(at, now),
      where: page.project_id
        ? titles.get(page.project_id) || "Project"
        : page.shared
          ? SHARED_GROUP.label
          : ITEMS_GROUP.label,
    };
  };
}
