/**
 * What a dataframe's frame says about the live table it draws: a link to the
 * table's own page, for someone who can open it, and a way to show the table to
 * the Page's readers when they can't see it, as after a paste.
 */
import type { Subscription } from "rxjs";
import { tablePath } from "../shared/routes.ts";
import type { RequestError } from "./request.ts";
import { diagramIcon } from "./diagram-icons.ts";
import type { TableAccess } from "./table-feed.ts";
import type { LiveTableSources } from "./table-source.ts";

export function tableBar({
  tables,
  tableId,
}: {
  tables: Pick<LiveTableSources, "hold" | "place">;
  tableId: string;
}) {
  const link = document.createElement("a");
  link.className = "wordgard-table-link";
  link.href = tablePath(tableId);
  link.title = "Open table";
  link.setAttribute("aria-label", "Open table");
  link.append(diagramIcon("openPage"));
  link.hidden = true;
  const note = document.createElement("p");
  note.className = "wordgard-table-note";
  note.setAttribute("role", "status");
  note.hidden = true;
  const said = note.appendChild(document.createElement("span"));
  const share = note.appendChild(document.createElement("button"));
  share.type = "button";
  share.textContent = "Show it to them";

  const paint = ({ canOpen, canWrite, placed }: TableAccess) => {
    link.hidden = !canOpen;
    note.hidden = placed || !canWrite;
    said.textContent = "People who can only open this Page can't see this table yet. ";
  };
  share.addEventListener("click", () => {
    share.disabled = true;
    tables
      .place(tableId)
      .catch((error: RequestError) => {
        said.textContent = `${error.message} `;
        // No second try changes which Project this Page is in.
        share.hidden = error.code === "table_outside_project";
      })
      .finally(() => (share.disabled = false));
  });
  let following: Subscription | undefined;
  return {
    link,
    note,
    connect() {
      following ??= tables.hold(tableId)?.access$.state$.subscribe(paint);
    },
    disconnect() {
      following?.unsubscribe();
      following = undefined;
    },
  };
}
